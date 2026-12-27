const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');
const { createWorkspaceAppFinder, launchWorkspaceApp } = require('./workspace-open-apps');

exports.registerWorkspaceFiles = ({ ipcMain, app, authorize }) => {
  const { shell, dialog } = require('electron');
  const watches = new Map();
  const subscriptions = new Map();
  const observedOwners = new WeakSet();
  const applications = createWorkspaceAppFinder(app);
  // Pre-warm discovery after startup so the first Work Panel open is instant.
  const warmTimer = setTimeout(() => applications.warm(), 400);
  warmTimer.unref?.();
  const send = payload => {
    const owner = subscriptions.get(payload.id)?.owner;
    if (owner && !owner.isDestroyed()) owner.send('workspace-files-event', payload);
  };
  const unwatch = (id, owner) => {
    const subscription = subscriptions.get(id);
    if (!subscription || (owner && subscription.owner !== owner)) return;
    subscriptions.delete(id);
    const { directory } = subscription;
    const record = watches.get(directory);
    if (!record) return;
    record.ids.delete(id);
    if (!record.ids.size) { clearTimeout(record.timer); record.watcher.close(); watches.delete(directory); }
  };
  const cleanup = owner => { for (const id of subscriptions.keys()) unwatch(id, owner); };
  ipcMain.handle('workspace-files-watch', (event, id, directory) => {
    const owner = authorize(event).webContents;
    if (typeof id !== 'string' || typeof directory !== 'string' || !path.isAbsolute(directory)) return false;
    directory = path.normalize(directory);
    const existing = subscriptions.get(id);
    if (existing && existing.owner !== owner) return false;
    unwatch(id, owner);
    if (!watches.has(directory)) {
      if (watches.size >= 64) return false;
      const record = { ids: new Set(), timer: null, watcher: null };
      try {
        record.watcher = fs.watch(directory, { persistent: false }, (_type, filename) => {
          const name = String(filename || '');
          if (['node_modules', '.git', '.next', '__pycache__'].includes(name)) return;
          // Sustained writes should deliver a bounded stream of refreshes.
          // Re-arming on every event could starve the UI indefinitely.
          if (record.timer) return;
          record.timer = setTimeout(() => {
            record.timer = null;
            for (const watchId of record.ids) send({ id: watchId, directory });
          }, 350);
        });
        record.watcher.on('error', () => { for (const watchId of [...record.ids]) { send({ id: watchId, directory, unavailable: true }); unwatch(watchId); } });
        watches.set(directory, record);
      } catch { return false; }
    }
    watches.get(directory).ids.add(id);
    subscriptions.set(id, { directory, owner });
    if (!observedOwners.has(owner)) {
      observedOwners.add(owner);
      const release = () => cleanup(owner);
      owner.once('destroyed', release);
      owner.on('render-process-gone', release);
      owner.on('did-start-navigation', (details, url, inPlace, mainFrame) => {
        const navigation = typeof url === 'object' && url ? url : details;
        if ((navigation?.isMainFrame ?? mainFrame) && !(navigation?.isSameDocument ?? inPlace)) release();
      });
    }
    return true;
  });
  ipcMain.on('workspace-files-unwatch', (event, id) => { try { unwatch(id, authorize(event).webContents); } catch {} });
  app.on('will-quit', () => cleanup());

  ipcMain.handle('workspace-open-apps', async (event, refresh = false) => {
    authorize(event);
    return (await applications.find(refresh === true)).map(({ id, name, folders }) => ({ id, name, folders }));
  });
  ipcMain.handle('workspace-open-file', async (event, filePath, application = 'default') => {
    const window = authorize(event);
    if (typeof filePath !== 'string' || filePath.includes('\0') || !path.isAbsolute(filePath)) throw new Error('Select a local file first.');
    if (typeof application !== 'string') throw new Error('Choose an application to open this path.');
    filePath = path.normalize(filePath);
    const targetStat = await fsp.stat(filePath);
    if (application === 'reveal') { shell.showItemInFolder(filePath); return; }
    if (application === 'save-as') {
      const sourceStat = await fsp.stat(filePath);
      if (!sourceStat.isFile()) throw new Error('Choose a file to save a copy.');
      const result = await dialog.showSaveDialog(window, { defaultPath: path.basename(filePath) });
      if (result.canceled || !result.filePath) return;
      const source = await fsp.realpath(filePath);
      const destination = await fsp.realpath(result.filePath).catch(() => path.resolve(result.filePath));
      const destinationStat = await fsp.stat(result.filePath).catch(() => null);
      if (destinationStat && sourceStat.ino && sourceStat.ino === destinationStat.ino && sourceStat.dev === destinationStat.dev) return;
      const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
      if (key(source) !== key(destination)) await fsp.copyFile(filePath, result.filePath);
      return;
    }
    if (application === 'default') { const error = await shell.openPath(filePath); if (error) throw new Error(error); return; }
    if (application === 'file-manager') {
      if (!targetStat.isDirectory()) { shell.showItemInFolder(filePath); return; }
      const entry = (await applications.find()).find(item => item.id === 'file-manager');
      if (entry?.wslExplorer) {
        await launchWorkspaceApp(entry, filePath, { isDirectory: true });
        return;
      }
      const error = await shell.openPath(filePath);
      if (error) throw new Error(error);
      return;
    }
    let selected = (await applications.find()).find(item => item.id === application);
    // An app may have moved, updated, or been uninstalled since the menu opened.
    if (!selected || !await fsp.access(selected.executable).then(() => true, () => false)) selected = (await applications.find(true)).find(item => item.id === application);
    if (!selected) throw new Error('This application is no longer available on this device. Refresh the editor list to update it.');
    if (targetStat.isDirectory() && !selected.folders) throw new Error(`${selected.name} opens files. Choose a file first.`);
    try { await launchWorkspaceApp(selected, filePath, { isDirectory: targetStat.isDirectory() }); }
    catch (error) { applications.invalidate(); throw error; }
  });

  // These read-only commands run only for a user-opened working-tree/branch
  // review. No stage, commit, reset, or push action is exposed by this panel.
  const git = (root, args) => new Promise((resolve, reject) => {
    execFile('git', ['--literal-pathspecs', '-C', root, ...args], { windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => error ? reject(new Error(String(stderr || error.message).trim())) : resolve(stdout));
  });
  const reviewTargets = new Map();
  const addedFileLines = content => {
    const lines = content ? content.split(/\r?\n/) : [];
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return { diffLines: lines.slice(0, 10000).map((content, index) => ({ type: 'added', content, newLine: index + 1 })), truncated: lines.length > 10000 };
  };
  const readAddedFile = async (repository, file) => {
    const target = path.join(repository, file);
    const stat = await fsp.lstat(target);
    if (stat.isSymbolicLink()) return { content: Buffer.from(await fsp.readlink(target)) };
    if (stat.isDirectory()) return { notice: 'New folder. Open Files to explore its contents.' };
    if (!stat.isFile()) return { notice: 'File is unavailable for an inline diff.' };
    if (stat.size > 2 * 1024 * 1024) return { notice: 'File is too large for an inline diff.' };
    const real = await fsp.realpath(target);
    const relative = path.relative(repository, real);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Invalid review path.');
    const handle = await fsp.open(real, 'r');
    try {
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ino !== stat.ino) return { notice: 'The file changed while reading it. Refresh the changes to try again.' };
      const content = buffer.subarray(0, length);
      return content.includes(0) ? { notice: 'Binary file added.' } : { content };
    } finally { await handle.close(); }
  };
  const addedFileDiff = async (repository, file) => {
    const { content, notice } = await readAddedFile(repository, file);
    return content ? addedFileLines(content.toString('utf8')) : { diffLines: [], notice };
  };
  const COMMIT_SHA_PATTERN = /^[a-f0-9]{40,64}$/;
  const resolveReviewTarget = async (root, scope, comparisonRef = '', commitSha = '') => {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Choose a project folder to review.');
    const repository = String(await git(root, ['rev-parse', '--show-toplevel'])).trim();
    const branch = String(await git(repository, ['symbolic-ref', '--short', 'HEAD']).catch(() => 'Detached HEAD')).trim();
    const upstream = String(await git(repository, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).catch(() => '')).trim();
    const references = String(await git(repository, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])).trim().split(/\r?\n/).filter(ref => ref && !ref.endsWith('/HEAD')).slice(0, 1200);
    const baseRef = comparisonRef || upstream || 'HEAD';
    if (typeof baseRef !== 'string' || baseRef.length > 1024 || /[\x00-\x1f]/.test(baseRef)) throw new Error('Choose a valid comparison branch.');
    const hasHead = await git(repository, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false);
    const gitDirectory = String(await git(repository, ['rev-parse', '--absolute-git-dir'])).trim();
    if (scope === 'commit') {
      const normalizedSha = typeof commitSha === 'string' ? commitSha.trim().toLowerCase() : '';
      if (!COMMIT_SHA_PATTERN.test(normalizedSha)) throw new Error('Choose a valid commit.');
      const resolvedCommit = String(await git(repository, ['rev-parse', '--verify', '--end-of-options', `${normalizedSha}^{commit}`])).trim();
      const parentCommit = await git(repository, ['rev-parse', '--verify', '--end-of-options', `${resolvedCommit}^1`]).then(out => String(out).trim(), () => '');
      return {
        repository, branch, upstream, gitDirectory, hasHead, references, baseRef,
        commitSha: resolvedCommit, parentCommit,
        base: parentCommit ? [parentCommit, resolvedCommit] : [],
      };
    }
    // Resolve the selected ref to an object ID before constructing a revision
    // range. Ref text is never treated as command options or shell input.
    const baseCommit = scope === 'branch' ? String(await git(repository, ['rev-parse', '--verify', '--end-of-options', baseRef + '^{commit}'])).trim() : '';
    return { repository, branch, upstream, gitDirectory, hasHead, references, baseRef, commitSha: '', parentCommit: '', base: scope === 'branch' ? [`${baseCommit}...HEAD`] : hasHead ? ['HEAD'] : [] };
  };
  const reviewTarget = (root, scope, baseRef = '', commitSha = '', refresh = false) => {
    const key = JSON.stringify([root, scope, baseRef, commitSha]);
    const cached = reviewTargets.get(key);
    if (!refresh && cached && Date.now() - cached.at < 2000) return cached.promise;
    const promise = resolveReviewTarget(root, scope, baseRef, commitSha).catch(error => { reviewTargets.delete(key); throw error; });
    reviewTargets.set(key, { at: Date.now(), promise });
    if (reviewTargets.size > 24) reviewTargets.delete(reviewTargets.keys().next().value);
    return promise;
  };
  const parseUnifiedDiffLines = (patch) => {
    let oldLine = 0, newLine = 0;
    const diffLines = [];
    for (const line of patch.split(/\r?\n/)) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); diffLines.push({ type: 'context', content: line }); }
      else if (oldLine || newLine) {
        if (line.startsWith('+')) diffLines.push({ type: 'added', content: line.slice(1), newLine: newLine++ });
        else if (line.startsWith('-')) diffLines.push({ type: 'removed', content: line.slice(1), oldLine: oldLine++ });
        else if (line.startsWith(' ')) diffLines.push({ type: 'unchanged', content: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
      }
      if (diffLines.length >= 10000) break;
    }
    return diffLines;
  };
  ipcMain.handle('workspace-review-commits', async (event, root) => {
    authorize(event);
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Choose a project folder to review.');
    const repository = String(await git(root, ['rev-parse', '--show-toplevel'])).trim();
    const hasHead = await git(repository, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false);
    if (!hasHead) return { root: repository, commits: [] };
    const output = String(await git(repository, ['log', '-n', '100', '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00%D%x00']));
    const fields = output.split('\0');
    const commits = [];
    for (let i = 0; i + 5 < fields.length; i += 6) {
      const hash = fields[i].replace(/^\r?\n/, '').trim();
      if (!COMMIT_SHA_PATTERN.test(hash)) continue;
      commits.push({
        hash,
        shortHash: fields[i + 1],
        author: fields[i + 2],
        date: fields[i + 3],
        subject: fields[i + 4],
        refs: fields[i + 5],
      });
    }
    return { root: repository, commits };
  });
  ipcMain.handle('workspace-review-list', async (event, root, scope = 'working', baseRef = '', commitSha = '') => {
    authorize(event);
    const target = await reviewTarget(root, scope, baseRef, commitSha, true);
    let files = [];
    if (scope === 'commit') {
      const args = target.parentCommit
        ? ['diff', '--name-status', '-z', '--no-renames', target.parentCommit, target.commitSha, '--']
        : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '--no-renames', target.commitSha, '--'];
      const entries = String(await git(target.repository, args)).split('\0');
      for (let i = 0; i + 1 < entries.length; i += 2) {
        if (entries[i]) files.push({ status: entries[i], relativePath: entries[i + 1] });
      }
    } else if (scope === 'branch') {
      const entries = String(await git(target.repository, ['diff', '--name-status', '-z', '--no-renames', ...target.base, '--'])).split('\0');
      for (let i = 0; i + 1 < entries.length; i += 2) files.push({ status: entries[i], relativePath: entries[i + 1] });
    } else {
      const entries = String(await git(target.repository, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])).split('\0');
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]; if (!entry) continue;
        const status = entry.slice(0, 2);
        if (target.hasHead || status !== 'AD') files.push({ status: status.trim(), relativePath: entry.slice(3) });
        if (/[RC]/.test(status)) i++;
      }
    }
    // Apply the chat's selected/touched folder boundary before pagination.
    files = files.filter(file => {
      const relative = path.relative(path.resolve(root), path.resolve(target.repository, file.relativePath));
      return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    });
    const stats = new Map();
    const numstatArgs = scope === 'commit'
      ? (target.parentCommit
        ? ['diff', '--numstat', '-z', '--no-renames', target.parentCommit, target.commitSha, '--']
        : ['diff-tree', '--root', '--no-commit-id', '--numstat', '-r', '-z', '--no-renames', target.commitSha, '--'])
      : (target.hasHead ? ['diff', '--numstat', '-z', '--no-renames', ...target.base, '--'] : null);
    const numstat = numstatArgs ? await git(target.repository, numstatArgs).catch(() => '') : '';
    for (const entry of numstat.split('\0')) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (match && match[1] !== '-') stats.set(match[3], { linesAdded: Number(match[1]), linesRemoved: Number(match[2]) });
    }
    const visibleFiles = files.slice(0, 1000);
    const added = scope === 'working' ? visibleFiles.filter(file => !target.hasHead || file.status === '??') : [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, added.length) }, async () => {
      for (let file = added[next++]; file; file = added[next++]) {
        const result = await readAddedFile(target.repository, file.relativePath).catch(() => null);
        const content = result?.content;
        if (!content) continue;
        let count = content.length > 0 && content[content.length - 1] !== 10 ? 1 : 0;
        for (const byte of content) if (byte === 10) count++;
        stats.set(file.relativePath, { linesAdded: count, linesRemoved: 0 });
      }
    }));
    return { root: target.repository, branch: target.branch, upstream: target.upstream, baseRef: target.baseRef, commitSha: target.commitSha, references: target.references, gitDirectory: target.gitDirectory, files: visibleFiles.map(file => ({ ...file, ...stats.get(file.relativePath), filepath: path.join(target.repository, file.relativePath), filename: path.basename(file.relativePath), directory: file.relativePath.endsWith('/'), isEdit: true })), truncated: files.length > visibleFiles.length };
  });
  ipcMain.handle('workspace-review-diff', async (event, root, relativePath, scope = 'working', expanded = false, baseRef = '', commitSha = '') => {
    authorize(event);
    if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)) throw new Error('Invalid review path.');
    const target = await reviewTarget(root, scope, baseRef, commitSha);
    const absolute = path.resolve(target.repository, relativePath);
    const relative = path.relative(target.repository, absolute);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Invalid review path.');
    // Git pathspecs use forward slashes, including in Windows repositories.
    const gitPath = relative.split(path.sep).join('/');
    if (!target.hasHead && scope === 'working') {
      const { content, notice } = await readAddedFile(target.repository, relative);
      if (!content) return { diffLines: [], patch: '', notice };
      const text = content.toString('utf8');
      const lines = text ? text.split(/\r?\n/) : [];
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      const added = lines.slice(0, 10000);
      const header = added.length ? `@@ -0,0 +1,${added.length} @@\n` : '';
      const syntheticPatch = `diff --git a/${gitPath} b/${gitPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${gitPath}\n${header}${added.map(line => '+' + line).join('\n')}${added.length ? '\n' : ''}`;
      return { ...addedFileLines(text), patch: syntheticPatch, notice: '' };
    }
    const diffArgs = scope === 'commit' && !target.parentCommit
      ? ['show', '--no-ext-diff', '--no-color', '--no-renames', '--format=', '--root', expanded ? '--unified=10000' : '--unified=6', target.commitSha, '--', gitPath]
      : ['diff', '--no-ext-diff', '--no-color', '--no-renames', expanded ? '--unified=10000' : '--unified=6', ...target.base, '--', gitPath];
    const patch = await git(target.repository, diffArgs);
    if (!patch && scope === 'working') {
      const untracked = await git(target.repository, ['ls-files', '--others', '--exclude-standard', '-z', '--', gitPath]);
      if (untracked.split('\0').includes(gitPath)) {
        const { content, notice } = await readAddedFile(target.repository, relative);
        if (!content) return { diffLines: [], patch: '', notice };
        const text = content.toString('utf8');
        const lines = text ? text.split(/\r?\n/) : [];
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        const added = lines.slice(0, 10000);
        const header = added.length ? `@@ -0,0 +1,${added.length} @@\n` : '';
        const syntheticPatch = `diff --git a/${gitPath} b/${gitPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${gitPath}\n${header}${added.map(line => '+' + line).join('\n')}${added.length ? '\n' : ''}`;
        return { ...addedFileLines(text), patch: syntheticPatch, notice: '' };
      }
    }
    const diffLines = parseUnifiedDiffLines(patch);
    const maxPatchChars = 4 * 1024 * 1024;
    const patchTruncated = patch.length > maxPatchChars;
    return {
      diffLines,
      patch: patchTruncated ? '' : patch,
      truncated: diffLines.length >= 10000 || patchTruncated,
      notice: /^Binary files .* differ$/m.test(patch) ? 'Binary file changed.' : patchTruncated ? 'Diff is too large for inline rendering. Open Files to inspect this file.' : '',
    };
  });
};
