const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pathToFileURL } = require('url');
const { execFile, spawn } = require('child_process');
const { createHostEnvironment, environmentValue } = require('./host-environment');

// IDs are persisted by the renderer. Keep existing IDs stable and match T3 Code's picker order.
const applications = [
  {
    id: 'cursor',
    name: 'Cursor',
    commands: ['cursor'],
    baseArgs: ['--classic'],
    launchStyle: 'goto',
    mac: ['Cursor.app'],
    win: ['Cursor/Cursor.exe'],
    winDir: 'Cursor',
    desktop: ['cursor', 'com.cursor.Cursor'],
    folders: true,
  },
  {
    id: 'trae',
    name: 'Trae',
    commands: ['trae'],
    launchStyle: 'goto',
    mac: ['Trae.app'],
    win: ['Trae/Trae.exe'],
    winDir: 'Trae',
    desktop: ['trae'],
    folders: true,
  },
  {
    id: 'kiro',
    name: 'Kiro',
    commands: ['kiro'],
    baseArgs: ['ide'],
    launchStyle: 'goto',
    mac: ['Kiro.app'],
    win: ['Kiro/Kiro.exe'],
    winDir: 'Kiro',
    desktop: ['kiro'],
    folders: true,
  },
  {
    id: 'code',
    name: 'VS Code',
    commands: ['code'],
    launchStyle: 'goto',
    mac: ['Visual Studio Code.app'],
    win: ['Microsoft VS Code/Code.exe'],
    winDir: 'Microsoft VS Code',
    desktop: ['code', 'com.visualstudio.code'],
    folders: true,
  },
  {
    id: 'code-insiders',
    name: 'VS Code Insiders',
    commands: ['code-insiders'],
    launchStyle: 'goto',
    mac: ['Visual Studio Code - Insiders.app'],
    win: ['Microsoft VS Code Insiders/Code - Insiders.exe'],
    winDir: 'Microsoft VS Code Insiders',
    desktop: ['code-insiders', 'com.visualstudio.code.insiders'],
    folders: true,
  },
  {
    id: 'vscodium',
    name: 'VSCodium',
    commands: ['codium'],
    launchStyle: 'goto',
    mac: ['VSCodium.app'],
    win: ['VSCodium/VSCodium.exe'],
    winDir: 'VSCodium',
    desktop: ['codium', 'com.vscodium.VSCodium'],
    folders: true,
  },
  {
    id: 'zed',
    name: 'Zed',
    commands: ['zed', 'zeditor'],
    launchStyle: 'direct-path',
    mac: ['Zed.app'],
    win: ['Zed/bin/zed.exe', 'Zed/zed.exe'],
    winDir: 'Zed',
    desktop: ['dev.zed.Zed', 'zed'],
    folders: true,
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    // Prefer the dedicated IDE launcher; keep Antigravity.app / Antigravity.exe fallback for existing installs.
    commands: ['antigravity-ide', 'agy-ide', 'antigravity'],
    launchStyle: 'goto',
    mac: ['Antigravity IDE.app', 'Antigravity.app'],
    win: ['Antigravity IDE/Antigravity IDE.exe', 'Antigravity/Antigravity.exe'],
    winDir: 'Antigravity IDE',
    desktop: ['antigravity-ide', 'antigravity', 'com.google.Antigravity'],
    folders: true,
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    commands: ['windsurf'],
    launchStyle: 'goto',
    mac: ['Windsurf.app'],
    win: ['Windsurf/Windsurf.exe'],
    winDir: 'Windsurf',
    desktop: ['windsurf', 'com.windsurf.Windsurf'],
    folders: true,
  },
  {
    id: 'devin',
    name: 'Devin',
    commands: ['devin-desktop'],
    launchStyle: 'goto',
    mac: ['Devin.app'],
    win: ['Devin/Devin.exe'],
    winDir: 'Devin',
    desktop: ['devin-desktop', 'devin'],
    folders: true,
  },
  {
    id: 'sublime',
    name: 'Sublime Text',
    commands: ['subl', 'sublime_text'],
    launchStyle: 'direct-path',
    mac: ['Sublime Text.app'],
    win: ['Sublime Text/sublime_text.exe', 'Sublime Text 3/sublime_text.exe'],
    desktop: ['sublime_text', 'com.sublimetext.three', 'com.sublimetext.four'],
    folders: true,
  },
  {
    id: 'idea',
    name: 'IntelliJ IDEA',
    commands: ['idea'],
    launchStyle: 'line-column',
    mac: ['IntelliJ IDEA.app', 'IntelliJ IDEA CE.app', 'IntelliJ IDEA Ultimate.app'],
    jetbrains: true,
    desktop: ['jetbrains-idea', 'jetbrains-idea-ce', 'intellij-idea-ultimate', 'intellij-idea-community'],
    folders: true,
  },
  {
    id: 'aqua',
    name: 'Aqua',
    commands: ['aqua'],
    launchStyle: 'line-column',
    mac: ['Aqua.app'],
    jetbrains: true,
    desktop: ['jetbrains-aqua'],
    folders: true,
  },
  {
    id: 'clion',
    name: 'CLion',
    commands: ['clion'],
    launchStyle: 'line-column',
    mac: ['CLion.app'],
    jetbrains: true,
    desktop: ['jetbrains-clion', 'clion'],
    folders: true,
  },
  {
    id: 'datagrip',
    name: 'DataGrip',
    commands: ['datagrip'],
    launchStyle: 'line-column',
    mac: ['DataGrip.app'],
    jetbrains: true,
    desktop: ['jetbrains-datagrip', 'datagrip'],
    folders: true,
  },
  {
    id: 'dataspell',
    name: 'DataSpell',
    commands: ['dataspell'],
    launchStyle: 'line-column',
    mac: ['DataSpell.app'],
    jetbrains: true,
    desktop: ['jetbrains-dataspell', 'dataspell'],
    folders: true,
  },
  {
    id: 'goland',
    name: 'GoLand',
    commands: ['goland'],
    launchStyle: 'line-column',
    mac: ['GoLand.app'],
    jetbrains: true,
    desktop: ['jetbrains-goland', 'goland'],
    folders: true,
  },
  {
    id: 'phpstorm',
    name: 'PhpStorm',
    commands: ['phpstorm'],
    launchStyle: 'line-column',
    mac: ['PhpStorm.app'],
    jetbrains: true,
    desktop: ['jetbrains-phpstorm', 'phpstorm'],
    folders: true,
  },
  {
    id: 'pycharm',
    name: 'PyCharm',
    commands: ['pycharm', 'pycharm-community', 'pycharm-professional'],
    launchStyle: 'line-column',
    mac: ['PyCharm.app', 'PyCharm CE.app', 'PyCharm Community Edition.app'],
    jetbrains: true,
    desktop: ['jetbrains-pycharm', 'jetbrains-pycharm-ce', 'pycharm', 'com.jetbrains.PyCharm-Community', 'com.jetbrains.PyCharm-Professional'],
    folders: true,
  },
  {
    id: 'rider',
    name: 'Rider',
    commands: ['rider'],
    launchStyle: 'line-column',
    mac: ['Rider.app', 'JetBrains Rider.app'],
    jetbrains: true,
    desktop: ['jetbrains-rider', 'rider'],
    folders: true,
  },
  {
    id: 'rubymine',
    name: 'RubyMine',
    commands: ['rubymine'],
    launchStyle: 'line-column',
    mac: ['RubyMine.app'],
    jetbrains: true,
    desktop: ['jetbrains-rubymine', 'rubymine'],
    folders: true,
  },
  {
    id: 'rustrover',
    name: 'RustRover',
    commands: ['rustrover'],
    launchStyle: 'line-column',
    mac: ['RustRover.app'],
    jetbrains: true,
    desktop: ['jetbrains-rustrover', 'rustrover'],
    folders: true,
  },
  {
    id: 'webstorm',
    name: 'WebStorm',
    commands: ['webstorm'],
    launchStyle: 'line-column',
    mac: ['WebStorm.app'],
    jetbrains: true,
    desktop: ['jetbrains-webstorm', 'webstorm'],
    folders: true,
  },
  {
    id: 'notepad++',
    name: 'Notepad++',
    commands: [],
    launchStyle: 'direct-path',
    win: ['Notepad++/notepad++.exe'],
    folders: false,
  },
  {
    id: 'notepad',
    name: 'Notepad',
    commands: [],
    launchStyle: 'direct-path',
    win: ['notepad.exe'],
    folders: false,
  },
  {
    id: 'textedit',
    name: 'TextEdit',
    commands: [],
    launchStyle: 'direct-path',
    mac: ['TextEdit.app'],
    folders: false,
  },
  {
    id: 'kate',
    name: 'Kate',
    commands: ['kate'],
    launchStyle: 'direct-path',
    desktop: ['org.kde.kate', 'kate'],
    folders: true,
  },
  {
    id: 'gedit',
    name: 'Text Editor (gedit)',
    commands: ['gedit'],
    launchStyle: 'direct-path',
    desktop: ['org.gnome.gedit', 'gedit'],
    folders: false,
  },
  {
    id: 'gnome-text-editor',
    name: 'GNOME Text Editor',
    commands: ['gnome-text-editor'],
    launchStyle: 'direct-path',
    desktop: ['org.gnome.TextEditor'],
    folders: false,
  },
];

const DISCOVERY_CACHE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 2_000;
const REGISTRY_TIMEOUT_MS = 1_500;
const WINDOWS_SHIM_UNSAFE_ARG_PATTERN = /[\u0000-\u001f\u007f"]/;
const WINDOWS_SHELL_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;
const APPIMAGE_ENV_KEYS = ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD'];
const APPIMAGE_PATH_ENV_SEPARATORS = {
  PATH: /:/,
  LD_LIBRARY_PATH: /[:;]/,
  XDG_DATA_DIRS: /:/,
  GSETTINGS_SCHEMA_DIR: /:/,
};

const unique = values => [...new Set(values.filter(Boolean))];

function normalizePosixParts(value) {
  return {
    absolute: value.startsWith('/'),
    parts: value.split('/').filter(part => part !== '' && part !== '.'),
  };
}

function isUnderAppDir(segment, appDir) {
  const normalized = normalizePosixParts(segment);
  if (
    normalized.absolute !== appDir.absolute ||
    normalized.parts.length < appDir.parts.length ||
    normalized.parts.includes('..')
  ) {
    return false;
  }
  return appDir.parts.every((part, index) => normalized.parts[index] === part);
}

// Strip AppImage mount entries so launched editors resolve against the host system.
function stripAppImageRuntimeEnv(env) {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return env;
  const scrubbed = { ...env };
  for (const key of APPIMAGE_ENV_KEYS) delete scrubbed[key];
  const appDir = env.APPDIR ? normalizePosixParts(env.APPDIR) : null;
  if (appDir && appDir.parts.length > 0) {
    for (const [key, separator] of Object.entries(APPIMAGE_PATH_ENV_SEPARATORS)) {
      const value = scrubbed[key];
      if (value === undefined) continue;
      const segments = String(value).split(separator);
      const kept = segments.filter(segment => !isUnderAppDir(segment, appDir));
      if (kept.length === segments.length) continue;
      if (kept.length === 0) delete scrubbed[key];
      else scrubbed[key] = kept.length === 1 && kept[0] === '' ? ':' : kept.join(':');
    }
  }
  return scrubbed;
}

function getFileManagerName(platform = process.platform) {
  if (platform === 'darwin') return 'Finder';
  if (platform === 'win32') return 'File Explorer';
  return 'Files';
}

function hasGraphicalLinuxSession(env) {
  return Boolean(
    (env.DISPLAY && String(env.DISPLAY).trim()) ||
    (env.WAYLAND_DISPLAY && String(env.WAYLAND_DISPLAY).trim()),
  );
}

function shouldUseWindowsHostFromWsl(platform, env) {
  return (
    platform === 'linux' &&
    (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined) &&
    env.SSH_CONNECTION === undefined &&
    env.SSH_TTY === undefined &&
    env.container === undefined
  );
}

function isPrereleaseZedPath(filePath) {
  const install = filePath
    .split(/[\\/]/)
    .slice(0, -1)
    .findLast(folder => folder.toLowerCase().includes('zed'))
    ?.toLowerCase();
  return Boolean(install && (install.includes('nightly') || install.includes('preview')));
}

// Prefix-only matching would let Insiders satisfy stable VS Code.
function isVersionedMacBundle(entry, bundleBase) {
  if (!entry.toLowerCase().startsWith(`${bundleBase.toLowerCase()} `) || !entry.toLowerCase().endsWith('.app')) {
    return false;
  }
  return /^\d[\d.]*$/.test(entry.slice(bundleBase.length + 1, -4));
}

function matchesMacBundle(definition, entryName) {
  if (!definition.mac) return false;
  const lower = entryName.toLowerCase();
  for (const name of definition.mac) {
    if (lower === name.toLowerCase()) return true;
    const base = name.slice(0, -4);
    if (definition.jetbrains && isVersionedMacBundle(entryName, base)) return true;
  }
  return false;
}

function runCommand(command, args, env, timeout = PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { env, windowsHide: true, timeout, maxBuffer: 512 * 1024, encoding: 'utf8' },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

async function accessible(file, bundle = false) {
  try {
    const stat = await fsp.stat(file);
    if (bundle ? !stat.isDirectory() : !stat.isFile()) return false;
    await fsp.access(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function readDirSafe(dir) {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

function buildPathListingReader(env, platform) {
  const pathValue = String(environmentValue(env, 'PATH') || '');
  const dirs = unique(
    pathValue
      .split(path.delimiter)
      .map(entry => (platform === 'win32' ? entry.trim().replace(/^"+|"+$/g, '') : entry))
      .filter(Boolean),
  );
  const listings = new Map();
  const readListing = async dir => {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (!listings.has(key)) {
      listings.set(
        key,
        readDirSafe(dir).then(entries => {
          const byLower = new Map();
          for (const entry of entries) {
            const lower = entry.toLowerCase();
            if (!byLower.has(lower)) byLower.set(lower, entry);
          }
          return { dir, entries, byLower };
        }),
      );
    }
    return listings.get(key);
  };
  const pathext =
    platform === 'win32'
      ? unique(
          String(environmentValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map(ext => ext.trim().toLowerCase())
            .filter(Boolean),
        )
      : [''];
  const commandNames = command => {
    if (platform !== 'win32') return [command];
    const ext = path.win32.extname(command).toLowerCase();
    if (ext && pathext.includes(ext)) return [command];
    return pathext.map(suffix => command + suffix);
  };
  const resolveAll = async command => {
    const matches = [];
    if (!command) return matches;
    const names = commandNames(command);
    const results = await Promise.all(dirs.map(readListing));
    for (const listing of results) {
      if (!listing.entries.length) continue;
      for (const name of names) {
        const found = platform === 'win32'
          ? listing.byLower.get(name.toLowerCase())
          : (listing.entries.includes(name) ? name : undefined);
        if (!found) continue;
        const full = path.join(listing.dir, found);
        if (await accessible(full)) matches.push(full);
      }
    }
    return unique(matches);
  };
  const resolveFirst = async command => {
    const matches = await resolveAll(command);
    return matches[0] || null;
  };
  return { resolveAll, resolveFirst };
}

// OpenZFS installs a `zed` daemon and Cursor Agent CLI installs a non-IDE `cursor` script.
function isEditorCommand(command, isZed, env) {
  return new Promise(resolve => {
    let settled = false;
    let output = '';
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child;
    try {
      child = spawn(command, ['--version'], {
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      // A slow first start after an update must not hide a working Cursor.
      finish(!isZed);
    }, PROBE_TIMEOUT_MS);
    child.stdout?.on('data', chunk => {
      if (output.length < 128) output += chunk.toString('utf8');
    });
    child.once('error', () => finish(false));
    child.once('exit', code => finish(code === 0 && (!isZed || output.startsWith('Zed'))));
  });
}

async function isKiroIdeLauncher(command) {
  const real = await fsp.realpath(command).catch(() => command);
  const install = path.dirname(path.dirname(real));
  if (/[\\/]resources[\\/]app$/i.test(install)) return true;
  return fsp.access(path.join(install, 'resources', 'app')).then(() => true, () => false);
}

// Fast Windows Registry App Paths lookup (replaces slow PowerShell + COM Start Menu walk).
async function queryWindowsAppPath(executableName, env) {
  const roots = [
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executableName}`,
    `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executableName}`,
    `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executableName}`,
  ];
  const systemRoot = environmentValue(env, 'SystemRoot') || 'C:\\Windows';
  const regExe = path.join(systemRoot, 'System32', 'reg.exe');
  for (const key of roots) {
    try {
      const stdout = await runCommand(regExe, ['query', key, '/ve'], env, REGISTRY_TIMEOUT_MS);
      const match = /REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(stdout);
      if (!match?.[1]) continue;
      let raw = match[1].trim().replace(/^"(.*)"$/, '$1');
      raw = raw.replace(/%([^%]+)%/g, (full, name) => environmentValue(env, name) || full);
      if (path.win32.isAbsolute(raw) && /\.exe$/i.test(raw) && (await accessible(raw))) {
        return raw;
      }
    } catch {}
  }
  return null;
}

function escapeWindowsShellArg(arg) {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  escaped = escaped.replace(/(\\*)$/, '$1$1');
  escaped = `"${escaped}"`;
  return escaped.replace(WINDOWS_SHELL_META_CHARS, '^$1');
}

function isWindowsShim(command) {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
}

async function resolveWindowsShimToExe(shimPath, definition) {
  const real = await fsp.realpath(shimPath).catch(() => shimPath);
  const exeNames = unique((definition.win || []).map(file => path.win32.basename(file)));
  const parent = path.dirname(real);
  const grandParent = path.dirname(parent);
  const candidates = [];
  for (const exeName of exeNames) {
    candidates.push(path.join(grandParent, exeName));
    if (path.basename(grandParent).toLowerCase() === 'app' && path.basename(path.dirname(grandParent)).toLowerCase() === 'resources') {
      candidates.push(path.join(path.dirname(path.dirname(grandParent)), exeName));
    }
    candidates.push(path.join(parent, exeName));
  }
  for (const candidate of unique(candidates)) {
    if (await accessible(candidate)) return candidate;
  }
  return null;
}

async function resolveMacBundleLauncher(bundlePath, definition) {
  const contents = path.join(bundlePath, 'Contents');
  const candidates = [];
  if (definition.jetbrains) {
    for (const command of definition.commands) {
      candidates.push(path.join(contents, 'MacOS', command));
    }
  } else if (definition.id === 'zed') {
    candidates.push(path.join(contents, 'MacOS', 'cli'));
  } else if (definition.commands.length) {
    for (const command of definition.commands) {
      candidates.push(path.join(contents, 'Resources', 'app', 'bin', command));
    }
    candidates.push(path.join(contents, 'Resources', 'app', 'bin', 'code'));
    if (definition.id === 'sublime') {
      candidates.push(path.join(contents, 'SharedSupport', 'bin', 'subl'));
    }
  }
  for (const candidate of unique(candidates)) {
    if (await accessible(candidate)) return candidate;
  }
  return null;
}

function desktopValues(source) {
  const values = {};
  let entry = false;
  for (const line of source.split(/\r?\n/)) {
    if (line.startsWith('[')) {
      entry = line.trim() === '[Desktop Entry]';
      continue;
    }
    if (!entry || line.startsWith('#')) continue;
    const match = /^([A-Za-z]+)=(.*)$/.exec(line);
    if (match) {
      values[match[1]] = match[2].replace(/\\([sntr\\])/g, (_, char) => ({ s: ' ', n: '\n', t: '\t', r: '\r', '\\': '\\' })[char]);
    }
  }
  return values;
}

function desktopArgs(value) {
  const args = [];
  let token = '';
  let quoted = false;
  let started = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if (char === '\\' && i + 1 < value.length && (!quoted || /["`$\\]/.test(value[i + 1]))) {
      token += value[++i];
      started = true;
    } else if (/\s/.test(char) && !quoted) {
      if (started) args.push(token);
      token = '';
      started = false;
    } else {
      token += char;
      started = true;
    }
  }
  if (quoted) return [];
  if (started) args.push(token);
  return args;
}

async function linuxDesktopEntries(home, env, pathLookup) {
  const dataRoots = unique([
    env.XDG_DATA_HOME || path.join(home, '.local/share'),
    ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'),
    path.join(home, '.local/share/flatpak/exports/share'),
    '/var/lib/flatpak/exports/share',
    '/var/lib/snapd/desktop',
  ]).filter(root => path.isAbsolute(root));
  const records = [];
  const seen = new Set();
  for (const root of dataRoots) {
    const directory = path.join(root, 'applications');
    const names = (await readDirSafe(directory)).filter(name => name.endsWith('.desktop')).sort();
    await Promise.all(
      names.map(async name => {
        if (seen.has(name)) return;
        seen.add(name);
        const filename = path.join(directory, name);
        const stat = await fsp.stat(filename).catch(() => null);
        if (!stat?.isFile() || stat.size > 256 * 1024) return;
        const source = await fsp.readFile(filename, 'utf8').catch(() => '');
        const values = desktopValues(source);
        if (
          values.Type !== 'Application' ||
          values.Hidden === 'true' ||
          values.NoDisplay === 'true' ||
          values.Terminal === 'true' ||
          !values.Exec
        ) {
          return;
        }
        const args = desktopArgs(values.Exec);
        const command = args.shift();
        if (!command) return;
        if (values.TryExec) {
          const tryOk = path.isAbsolute(values.TryExec)
            ? await accessible(values.TryExec)
            : Boolean(await pathLookup.resolveFirst(values.TryExec));
          if (!tryOk) return;
        }
        const executable = path.isAbsolute(command)
          ? (await accessible(command)) ? command : null
          : await pathLookup.resolveFirst(command);
        if (!executable) return;
        const id = name.slice(0, -8).toLowerCase();
        const definition = applications.find(
          item =>
            item.desktop?.some(alias => id === alias.toLowerCase() || id === `${alias.toLowerCase()}_${alias.toLowerCase()}`) ||
            (item.desktop &&
              (values.Name?.toLowerCase() === item.name.toLowerCase() ||
                item.commands.includes(path.basename(command)))),
        );
        if (definition) {
          records.push({
            id: definition.id,
            executable,
            args,
            desktopFile: filename,
            displayName: values.Name || definition.name,
            cwd: values.Path,
          });
        }
      }),
    );
  }
  return records;
}

async function listToolboxScripts(dir, command, suffix) {
  const entries = await readDirSafe(dir);
  const numbered = entries
    .filter(
      entry =>
        entry.startsWith(command) &&
        entry.endsWith(suffix) &&
        /^\d+$/.test(entry.slice(command.length, entry.length - suffix.length)),
    )
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  return [
    path.join(dir, `${command}${suffix}`),
    ...numbered.map(entry => path.join(dir, entry)),
  ];
}

async function hasUsableLinuxDirectoryHandler(env, pathLookup) {
  if (!(await pathLookup.resolveFirst('xdg-mime'))) return false;
  const hostEnv = { ...env };
  delete hostEnv.DISPLAY;
  try {
    const stdout = await runCommand('xdg-mime', ['query', 'default', 'inode/directory'], hostEnv, PROBE_TIMEOUT_MS);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function resolveFileManagerCandidate(platform, env, pathLookup) {
  if (platform === 'darwin') {
    return { id: 'file-manager', name: getFileManagerName(platform), folders: true, executable: '/usr/bin/open', nativeOpen: true };
  }
  if (platform === 'win32') {
    const systemRoot = environmentValue(env, 'SystemRoot') || 'C:\\Windows';
    return { id: 'file-manager', name: getFileManagerName(platform), folders: true, executable: path.join(systemRoot, 'explorer.exe'), nativeOpen: true };
  }
  if (shouldUseWindowsHostFromWsl(platform, env) && env.WSL_DISTRO_NAME?.trim()) {
    const explorer = await pathLookup.resolveFirst('explorer.exe');
    if (explorer) {
      return { id: 'file-manager', name: 'File Explorer', folders: true, executable: explorer, wslExplorer: true };
    }
  }
  if (hasGraphicalLinuxSession(env)) {
    const xdgOpen = await pathLookup.resolveFirst('xdg-open');
    if (xdgOpen && (await hasUsableLinuxDirectoryHandler(env, pathLookup))) {
      return { id: 'file-manager', name: getFileManagerName(platform), folders: true, executable: xdgOpen, nativeOpen: true };
    }
  }
  return null;
}

async function resolveWslWindowsPath(target, distroName, env) {
  const fallback = () => {
    const relative = target.replace(/^\/+/, '').replaceAll('/', '\\');
    return `\\\\wsl.localhost\\${distroName}${relative ? `\\${relative}` : ''}`;
  };
  try {
    const out = await runCommand('wslpath', ['-w', target], env, PROBE_TIMEOUT_MS);
    return out.trim() || fallback();
  } catch {
    return fallback();
  }
}

function buildEditorLaunchArgs(definition, resolved, target, isDirectory) {
  const baseArgs = resolved.baseArgs || [];
  if (definition.launchStyle === 'goto') {
    // Open folders in a new window so we don't replace the user's active IDE window.
    return [...baseArgs, ...(isDirectory ? ['--new-window'] : []), target];
  }
  return [...baseArgs, target];
}

exports.getFileManagerName = getFileManagerName;

exports.createWorkspaceAppFinder = app => {
  let cache = null;
  let pending = null;
  let revalidating = null;

  async function discover() {
    const home = app.getPath('home');
    const env = createHostEnvironment();
    const platform = process.platform;
    const pathLookup = buildPathListingReader(env, platform);

    const macRoots =
      platform === 'darwin'
        ? unique([
            path.join(home, 'Applications'),
            '/Applications',
            '/System/Applications',
            '/System/Applications/Utilities',
            '/Applications/Utilities',
          ])
        : [];
    const macDirListings =
      platform === 'darwin'
        ? await Promise.all(macRoots.map(async root => ({ root, entries: await readDirSafe(root) })))
        : [];
    const macToolboxDir =
      platform === 'darwin' && home
        ? path.join(home, 'Library', 'Application Support', 'JetBrains', 'Toolbox', 'scripts')
        : '';

    const localAppData = platform === 'win32' ? environmentValue(env, 'LOCALAPPDATA') : '';
    const winRoots =
      platform === 'win32'
        ? unique([
            localAppData && path.join(localAppData, 'Programs'),
            localAppData,
            environmentValue(env, 'ProgramW6432'),
            environmentValue(env, 'ProgramFiles'),
            environmentValue(env, 'ProgramFiles(x86)'),
          ])
        : [];
    const winJetBrainsDirs =
      platform === 'win32'
        ? await Promise.all(
            winRoots.flatMap(root => [root, path.join(root, 'JetBrains')]).map(async dir => ({
              dir,
              entries: await readDirSafe(dir),
            })),
          )
        : [];
    const winToolboxDir =
      platform === 'win32' && localAppData
        ? path.join(localAppData, 'JetBrains', 'Toolbox', 'scripts')
        : '';

    const linuxDesktops =
      platform === 'linux' ? await linuxDesktopEntries(home, env, pathLookup) : [];
    const linuxDataHome =
      platform === 'linux'
        ? env.XDG_DATA_HOME || (home ? path.join(home, '.local', 'share') : '')
        : '';
    const linuxToolboxDir = linuxDataHome
      ? path.join(linuxDataHome, 'JetBrains', 'Toolbox', 'scripts')
      : '';
    const linuxCliDirs =
      platform === 'linux'
        ? unique([
            ...(home ? [path.join(home, '.local', 'bin')] : []),
            '/usr/local/bin',
            '/usr/bin',
            '/snap/bin',
          ])
        : [];

    const resolveOne = async definition => {
      const baseArgs = definition.baseArgs || [];

      if (platform === 'darwin') {
        const preferBundle = definition.id === 'zed';
        const probeCursor = definition.id === 'cursor';

        if (!preferBundle && !probeCursor) {
          for (const command of definition.commands) {
            const match = await pathLookup.resolveFirst(command);
            if (!match) continue;
            const resolvedBaseArgs =
              definition.id === 'kiro' && (await isKiroIdeLauncher(match)) ? [] : baseArgs;
            return { id: definition.id, name: definition.name, folders: definition.folders, executable: match, baseArgs: resolvedBaseArgs, launchStyle: definition.launchStyle };
          }
        }

        for (const { root, entries } of macDirListings) {
          const matched = entries.filter(entry => matchesMacBundle(definition, entry));
          // Prefer exact matches in declared priority order before versioned bundles.
          matched.sort((a, b) => {
            const rank = name => {
              const lower = name.toLowerCase();
              const exactIndex = definition.mac?.findIndex(item => item.toLowerCase() === lower) ?? -1;
              return exactIndex >= 0 ? exactIndex : (definition.mac?.length ?? 0) + 1;
            };
            return rank(a) - rank(b) || b.localeCompare(a);
          });
          for (const entry of matched) {
            const bundlePath = path.join(root, entry);
            if (!(await accessible(bundlePath, true))) continue;
            const cli = await resolveMacBundleLauncher(bundlePath, definition);
            if (cli) {
              const resolvedBaseArgs = definition.id === 'kiro' ? [] : baseArgs;
              return { id: definition.id, name: definition.name, folders: definition.folders, executable: cli, bundlePath, baseArgs: resolvedBaseArgs, launchStyle: definition.launchStyle };
            }
            return { id: definition.id, name: definition.name, folders: definition.folders, executable: bundlePath, bundle: true, baseArgs: [], launchStyle: definition.launchStyle };
          }
        }

        if (definition.jetbrains && macToolboxDir && definition.commands.length) {
          const scripts = await listToolboxScripts(macToolboxDir, definition.commands[0], '');
          for (const script of scripts) {
            if (await accessible(script)) {
              return { id: definition.id, name: definition.name, folders: definition.folders, executable: script, baseArgs, launchStyle: definition.launchStyle };
            }
          }
        }

        if (preferBundle || probeCursor) {
          for (const command of definition.commands) {
            const matches = await pathLookup.resolveAll(command);
            for (const match of matches) {
              if (await isEditorCommand(match, definition.id === 'zed', env)) {
                return { id: definition.id, name: definition.name, folders: definition.folders, executable: match, baseArgs, launchStyle: definition.launchStyle };
              }
            }
          }
        }
        return null;
      }

      if (platform === 'win32') {
        const candidates = [];

        if (definition.id === 'zed') {
          let firstMatch = null;
          for (const command of definition.commands) {
            const matches = await pathLookup.resolveAll(command);
            const stable = matches.find(file => !isPrereleaseZedPath(file));
            if (stable) {
              return { id: definition.id, name: definition.name, folders: definition.folders, executable: stable, baseArgs, launchStyle: definition.launchStyle };
            }
            if (!firstMatch && matches.length) firstMatch = matches[0];
          }
          for (const root of winRoots) {
            for (const relative of definition.win || []) {
              candidates.push(path.join(root, relative));
            }
          }
          for (const candidate of unique(candidates)) {
            if (await accessible(candidate)) {
              return { id: definition.id, name: definition.name, folders: definition.folders, executable: candidate, baseArgs, launchStyle: definition.launchStyle };
            }
          }
          if (firstMatch) {
            return { id: definition.id, name: definition.name, folders: definition.folders, executable: firstMatch, baseArgs, launchStyle: definition.launchStyle };
          }
          return null;
        }

        if (definition.jetbrains) {
          const command = definition.commands[0];
          for (const alias of definition.commands) {
            const found = await pathLookup.resolveFirst(alias);
            if (found) candidates.push(found);
          }
          for (const { dir, entries } of winJetBrainsDirs) {
            const matching = entries
              .filter(entry => entry === definition.name || entry.startsWith(`${definition.name} `))
              .sort((a, b) => b.localeCompare(a));
            for (const entry of matching) {
              candidates.push(path.join(dir, entry, 'bin', `${command}64.exe`));
              candidates.push(path.join(dir, entry, 'bin', `${command}.exe`));
            }
          }
          if (winToolboxDir) {
            candidates.push(...(await listToolboxScripts(winToolboxDir, command, '.cmd')));
          }
          for (const candidate of unique(candidates)) {
            if (await accessible(candidate)) {
              return { id: definition.id, name: definition.name, folders: definition.folders, executable: candidate, baseArgs, launchStyle: definition.launchStyle };
            }
          }
          return null;
        }

        if (definition.id === 'notepad') {
          const sysRoot = environmentValue(env, 'SystemRoot') || 'C:\\Windows';
          candidates.push(path.join(sysRoot, 'System32', 'notepad.exe'));
        }

        // Prefer direct install executables over .cmd shims so arguments never cross cmd.exe.
        for (const root of winRoots) {
          for (const relative of definition.win || []) {
            candidates.push(path.join(root, relative));
          }
          if (definition.winDir) {
            const command = definition.commands[0];
            candidates.push(path.join(root, definition.winDir, 'bin', `${command}.cmd`));
          }
        }

        for (const exeName of unique((definition.win || []).map(file => path.win32.basename(file)))) {
          const found = await pathLookup.resolveFirst(exeName);
          if (found) candidates.push(found);
        }

        for (const command of definition.commands) {
          const shim = await pathLookup.resolveFirst(`${command}.cmd`);
          if (shim) {
            const exe = await resolveWindowsShimToExe(shim, definition);
            if (exe) candidates.unshift(exe);
            else candidates.push(shim);
          }
        }

        for (const candidate of unique(candidates)) {
          if (!(await accessible(candidate))) continue;
          const resolvedBaseArgs =
            definition.id === 'kiro' && (await isKiroIdeLauncher(candidate)) ? [] : baseArgs;
          return { id: definition.id, name: definition.name, folders: definition.folders, executable: candidate, baseArgs: resolvedBaseArgs, launchStyle: definition.launchStyle };
        }

        // Fast registry App Paths fallback only when PATH + standard install directories missed.
        for (const exeName of unique((definition.win || []).map(file => path.win32.basename(file)))) {
          const regExe = await queryWindowsAppPath(exeName, env);
          if (regExe) {
            const resolvedBaseArgs =
              definition.id === 'kiro' && (await isKiroIdeLauncher(regExe)) ? [] : baseArgs;
            return { id: definition.id, name: definition.name, folders: definition.folders, executable: regExe, baseArgs: resolvedBaseArgs, launchStyle: definition.launchStyle };
          }
        }
        return null;
      }

      if (platform === 'linux') {
        const probeCursor = definition.id === 'cursor';
        const isZed = definition.id === 'zed';
        const desktopMatches = linuxDesktops.filter(item => item.id === definition.id);
        if (desktopMatches.length && !probeCursor && !isZed) {
          const record = desktopMatches[0];
          const resolvedBaseArgs =
            definition.id === 'kiro' && (await isKiroIdeLauncher(record.executable)) ? [] : baseArgs;
          return {
            id: definition.id,
            name: definition.name,
            folders: definition.folders,
            executable: record.executable,
            args: record.args,
            cwd: record.cwd,
            displayName: record.displayName,
            desktopFile: record.desktopFile,
            baseArgs: resolvedBaseArgs,
            launchStyle: definition.launchStyle,
          };
        }

        const commandOrder = isZed ? ['zeditor', 'zed'] : definition.commands;
        const candidates = [];
        for (const name of commandOrder) {
          const fromPath = await pathLookup.resolveAll(name);
          candidates.push(...fromPath);
          for (const dir of linuxCliDirs) candidates.push(path.join(dir, name));
        }
        if (definition.jetbrains && linuxToolboxDir && definition.commands.length) {
          candidates.push(...(await listToolboxScripts(linuxToolboxDir, definition.commands[0], '')));
        }
        for (const record of desktopMatches) candidates.push(record.executable);

        for (const candidate of unique(candidates)) {
          if (!(await accessible(candidate))) continue;
          const mustProbe = probeCursor || (isZed && path.basename(candidate) === 'zed');
          if (mustProbe && !(await isEditorCommand(candidate, isZed, env))) continue;
          const record = desktopMatches.find(item => item.executable === candidate);
          const resolvedBaseArgs =
            definition.id === 'kiro' && (await isKiroIdeLauncher(candidate)) ? [] : baseArgs;
          return {
            id: definition.id,
            name: definition.name,
            folders: definition.folders,
            executable: candidate,
            args: record?.args,
            cwd: record?.cwd,
            displayName: record?.displayName,
            desktopFile: record?.desktopFile,
            baseArgs: resolvedBaseArgs,
            launchStyle: definition.launchStyle,
          };
        }
      }

      return null;
    };

    const [editors, fileManager] = await Promise.all([
      Promise.all(applications.map(resolveOne)),
      resolveFileManagerCandidate(platform, env, pathLookup),
    ]);
    const list = editors.filter(Boolean);
    if (fileManager) list.push(fileManager);
    return list;
  }

  const refreshCache = () => {
    const promise = discover()
      .then(value => {
        cache = { value, time: Date.now() };
        return value;
      })
      .finally(() => {
        if (pending === promise) pending = null;
        if (revalidating === promise) revalidating = null;
      });
    return promise;
  };

  return {
    async find(force = false) {
      if (force) {
        if (pending) return pending;
        pending = refreshCache();
        return pending;
      }
      if (cache) {
        // Stale-while-revalidate: answer immediately and refresh quietly in the background.
        if (Date.now() - cache.time >= DISCOVERY_CACHE_TTL_MS && !revalidating && !pending) {
          revalidating = refreshCache().catch(() => null);
        }
        return cache.value;
      }
      if (pending) return pending;
      pending = refreshCache();
      return pending;
    },
    warm() {
      if (cache || pending || revalidating) return;
      revalidating = refreshCache().catch(() => null);
    },
    invalidate() {
      cache = null;
    },
  };
};

exports.launchWorkspaceApp = async (selected, filePath, options = {}) => {
  const env = stripAppImageRuntimeEnv(createHostEnvironment());
  const isDirectory = Boolean(options.isDirectory);

  if (selected.wslExplorer && env.WSL_DISTRO_NAME) {
    const target = await resolveWslWindowsPath(filePath, env.WSL_DISTRO_NAME, env);
    await new Promise((resolve, reject) => {
      const child = spawn(selected.executable, [target], {
        env,
        detached: true,
        stdio: 'ignore',
        shell: false,
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
    return;
  }

  if (selected.bundle) {
    await runCommand('/usr/bin/open', ['-a', selected.executable, filePath], env, 6_000);
    return;
  }

  let command = selected.executable;
  let args = [];

  if (selected.args?.length) {
    let supplied = false;
    for (const argument of selected.args) {
      if (argument === '%i') continue;
      if (/^%[fFuU]$/.test(argument)) {
        supplied = true;
        args.push(/[uU]/.test(argument) ? pathToFileURL(filePath).href : filePath);
        continue;
      }
      if (/^%[dDnNvm]$/.test(argument)) continue;
      const expanded = argument.replace(/%([%ckfFuU])/g, (_, code) => {
        if (code === '%') return '%';
        if (code === 'c') return selected.displayName || selected.name;
        if (code === 'k') return selected.desktopFile || '';
        supplied = true;
        return /[uU]/.test(code) ? pathToFileURL(filePath).href : filePath;
      });
      args.push(expanded);
    }
    if (!supplied) args.push(filePath);
    if (selected.baseArgs?.length) args = [...selected.baseArgs, ...args];
  } else {
    args = buildEditorLaunchArgs(selected, selected, filePath, isDirectory);
  }

  let useShell = false;
  if (isWindowsShim(command)) {
    if (args.some(arg => WINDOWS_SHIM_UNSAFE_ARG_PATTERN.test(arg))) {
      throw new Error(`${selected.name} cannot open a path containing line breaks or double quotes.`);
    }
    command = escapeWindowsShellArg(command);
    args = args.map(escapeWindowsShellArg);
    useShell = true;
  }

  let cwd = isDirectory ? filePath : path.dirname(filePath);
  if (
    selected.cwd &&
    path.isAbsolute(selected.cwd) &&
    (await fsp.stat(selected.cwd).then(stat => stat.isDirectory(), () => false))
  ) {
    cwd = selected.cwd;
  }

  // Resolve immediately once the detached process spawns — no artificial UI freeze.
  await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        detached: true,
        stdio: 'ignore',
        shell: useShell,
        windowsHide: useShell || selected.id === 'zed',
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
};
