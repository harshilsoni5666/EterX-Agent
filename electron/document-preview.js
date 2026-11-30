const fs = require('fs/promises');
const { rmSync } = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { execFile } = require('child_process');
const { promisify } = require('util');

const run = promisify(execFile);
const sessions = new WeakMap();
const supported = /\.(docx?|pptx?|xlsx?|od[stp]|rtf)$/i;
const MAX_ACTIVE_CONVERSIONS = 2;
const MAX_CACHED_RESULTS = 32;
const CONVERSION_TIMEOUT = 50_000;
const WORD_UNAVAILABLE = 42;

function previewSession(app) {
  let session = sessions.get(app);
  if (!session) {
    session = { results: new Map(), active: 0, abort: new AbortController() };
    sessions.set(app, session);
    app.once('will-quit', () => {
      session.abort.abort();
      if (session.directory) {
        try { rmSync(session.directory, { recursive: true, force: true }); } catch { /* The OS can reclaim an in-use temp file. */ }
      }
    });
  }
  return session;
}

function libreOfficeCommands(app) {
  if (process.platform === 'darwin') {
    return [
      '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      path.join(app.getPath('home'), 'Applications', 'LibreOffice.app', 'Contents', 'MacOS', 'soffice'),
      'soffice', 'libreoffice',
    ];
  }
  if (process.platform === 'win32') {
    return [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
      .filter(Boolean).map(root => path.join(root, 'LibreOffice', 'program', 'soffice.exe')).concat('soffice.exe');
  }
  return ['libreoffice', 'soffice', '/usr/bin/libreoffice', '/usr/bin/soffice'];
}

function fileVersion(stats) {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

async function convert(app, session, source, version) {
  session.pendingDirectory ||= fs.mkdtemp(path.join(app.getPath('temp'), 'eterx-document-')).then(directory => {
    session.directory = directory;
    return directory;
  }).catch(error => { session.pendingDirectory = undefined; throw error; });
  const root = await session.pendingDirectory;
  const directory = await fs.mkdtemp(path.join(root, 'layout-'));
  const destination = path.join(directory, 'preview.pdf');
  const generated = path.join(directory, path.basename(source, path.extname(source)) + '.pdf');
  const deadline = Date.now() + CONVERSION_TIMEOUT;
  const options = { signal: session.abort.signal, windowsHide: true, maxBuffer: 1024 * 1024 };
  const ready = async file => {
    const stats = await fs.stat(file).catch(() => null);
    return stats?.isFile() && stats.size > 0;
  };
  const finish = async file => {
    const stats = await fs.stat(source, { bigint: true }).catch(() => null);
    if (!stats || fileVersion(stats) !== version) return { error: 'changed' };
    const output = path.join(root, `${path.basename(directory)}.pdf`);
    await fs.rename(file, output);
    return { path: output };
  };

  try {
    let converterFound = false;
    if (process.platform === 'win32' && /\.(docx?|rtf)$/i.test(source)) {
      // Environment variables preserve native paths without shell expansion.
      const script = `$ErrorActionPreference = 'Stop'; if (-not [type]::GetTypeFromProgID('Word.Application')) { exit ${WORD_UNAVAILABLE} }; $word = $null; $doc = $null; try { $word = New-Object -ComObject Word.Application; $word.Visible = $false; $word.DisplayAlerts = 0; $word.AutomationSecurity = 3; $doc = $word.Documents.Open($env:ETERX_PREVIEW_SOURCE, $false, $true); $doc.ExportAsFixedFormat($env:ETERX_PREVIEW_PDF, 17); } finally { if ($doc) { $doc.Close($false) }; if ($word) { $word.Quit() } }`;
      try {
        await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
          ...options, timeout: 30_000, env: { ...process.env, ETERX_PREVIEW_SOURCE: source, ETERX_PREVIEW_PDF: destination },
        });
        converterFound = true;
        if (await ready(destination)) return await finish(destination);
      } catch (error) {
        converterFound = error.code !== WORD_UNAVAILABLE && error.code !== 'ENOENT';
      }
    }

    // Each conversion gets an isolated profile even when LibreOffice is open.
    const profile = `-env:UserInstallation=${pathToFileURL(path.join(directory, 'profile')).href}`;
    for (const command of new Set(libreOfficeCommands(app))) {
      const timeout = deadline - Date.now();
      if (timeout <= 0 || session.abort.signal.aborted) break;
      try {
        await run(command, [profile, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', directory, source], { ...options, timeout });
        converterFound = true;
        if (await ready(generated)) return await finish(generated);
      } catch (error) {
        if (error.code !== 'ENOENT') converterFound = true;
      }
    }
    return { error: converterFound ? 'failed' : 'unavailable' };
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

exports.convertDocumentToPdf = async (app, source) => {
  if (typeof source !== 'string' || source.includes('\0') || !path.isAbsolute(source) || !supported.test(source)) return { error: 'unsupported' };
  const target = await fs.realpath(source).catch(() => null);
  const stats = target && await fs.stat(target, { bigint: true }).catch(() => null);
  if (!stats?.isFile()) return { error: 'missing' };
  const version = fileVersion(stats);
  const key = `${target}\0${path.extname(source).toLowerCase()}\0${version}`;
  const session = previewSession(app);
  const existing = session.results.get(key);
  if (existing) {
    session.results.delete(key);
    session.results.set(key, existing);
    return existing.promise;
  }
  if (session.active >= MAX_ACTIVE_CONVERSIONS) return { error: 'busy' };

  session.active++;
  const entry = { done: false };
  entry.promise = convert(app, session, source, version).then(result => {
    if (!result.path) session.results.delete(key);
    return result;
  }).catch(error => {
    session.results.delete(key);
    throw error;
  }).finally(() => {
    entry.done = true;
    session.active--;
    for (const [oldKey, oldEntry] of session.results) {
      if (session.results.size <= MAX_CACHED_RESULTS) break;
      // Keep the files for open readers until EterX quits. Only evict the
      // lookup so the cache does not retain an entry for every unique file.
      if (oldEntry.done) session.results.delete(oldKey);
    }
  });
  session.results.set(key, entry);
  return entry.promise;
};
