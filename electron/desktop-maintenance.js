'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// The legacy directories are recovery copies. Scan a given source only
// until it has been imported successfully, and never replace newer files.
async function importLegacyDirectory(source, destination, markerRoot) {
  const info = await statIfPresent(source);
  if (!info?.isDirectory() || info.isSymbolicLink()) return;
  const identity = crypto.createHash('sha256')
    .update(JSON.stringify([source, destination, info.dev, info.ino, info.birthtimeMs]))
    .digest('hex');
  const marker = path.join(markerRoot, identity);
  if ((await statIfPresent(marker))?.isFile() && (await statIfPresent(destination))?.isDirectory()) return;
  await fs.cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: async (from, to) => {
      const entry = await fs.lstat(from);
      if (!entry.isDirectory() && !entry.isFile()) return false;
      const existing = await statIfPresent(to);
      return !existing || (entry.isDirectory() && existing.isDirectory() && !existing.isSymbolicLink());
    },
  });
  await fs.mkdir(markerRoot, { recursive: true, mode: 0o700 });
  await fs.writeFile(marker, new Date().toISOString(), { mode: 0o600, flag: 'wx' })
    .catch(error => { if (error.code !== 'EEXIST') throw error; });
}

async function importRuntimeState(profile, data, quitting) {
  const root = path.join(profile, 'runtime');
  if (!(await statIfPresent(root))?.isDirectory()) return;
  const markers = path.join(data, 'settings', '.migrations');
  for (const version of await fs.readdir(root, { withFileTypes: true })) {
    if (!version.isDirectory()) continue;
    for (const name of ['.workspaces', '.temp']) {
      if (quitting()) return;
      await importLegacyDirectory(path.join(root, version.name, name), path.join(data, name), markers);
    }
  }
}

function bootstrapCache(profile, home) {
  if (process.platform === 'win32') {
    const root = path.join(profile, 'Installer');
    return { root, downloads: path.join(root, 'downloads'), lock: path.join(root, 'install.lock'), os: 'win', ext: 'exe' };
  }
  const mac = process.platform === 'darwin';
  const xdg = (key, fallback) => path.isAbsolute(process.env[key] || '') ? process.env[key] : path.join(home, fallback);
  const cache = mac ? path.join(home, 'Library', 'Caches') : xdg('XDG_CACHE_HOME', '.cache');
  const state = mac ? path.join(home, 'Library', 'Logs') : xdg('XDG_STATE_HOME', '.local/state');
  const root = path.join(cache, 'EterX');
  return {
    root, downloads: path.join(root, 'Installer'), lock: path.join(state, 'EterX', '.install.lock'),
    os: mac ? 'mac' : 'linux', ext: mac ? 'zip' : 'AppImage',
  };
}

function olderRelease(candidate, current) {
  if (!/^\d+\.\d+\.\d+$/.test(candidate) || !/^\d+\.\d+\.\d+$/.test(current)) return false;
  const parts = candidate.split('.').map(Number);
  const active = current.split('.').map(Number);
  const difference = parts.findIndex((part, i) => part !== active[i]);
  return difference !== -1 && parts[difference] < active[difference];
}

// Only the bootstrap cache is owned here. The updater's pending downloads,
// installed application, recovery data and user Downloads directory are separate.
async function retireInstallerDownloads(profile, home, version, quitting) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return;
  const { root, downloads, lock, os, ext } = bootstrapCache(profile, home);
  if (!(await statIfPresent(root))?.isDirectory() || !(await statIfPresent(downloads))?.isDirectory() ||
      await statIfPresent(lock)) return;
  const cutoff = Date.now() - 30 * 86400_000;
  const candidates = [];
  for (const entry of await fs.readdir(downloads, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = /^EterX-(\d+\.\d+\.\d+)-(win|linux|mac)-(x64|arm64|x86_64)\.(exe|zip|AppImage)(\.part)?$/.exec(entry.name);
    if (!match || match[2] !== os || match[4] !== ext || !olderRelease(match[1], version)) continue;
    if (match[3] !== process.arch && !(os === 'linux' && process.arch === 'x64' && match[3] === 'x86_64')) continue;
    const file = path.join(downloads, entry.name);
    const stat = await statIfPresent(file);
    if (stat?.isFile() && stat.nlink === 1) candidates.push({ file, stat, partial: Boolean(match[5]) });
  }
  // Retain the last complete installer for offline recovery.
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const recovery = candidates.find(item => !item.partial);
  for (const item of candidates) {
    if (quitting() || await statIfPresent(lock)) return;
    if (item === recovery || item.stat.mtimeMs >= cutoff) continue;
    const currentFile = await statIfPresent(item.file);
    if (currentFile?.isFile() && currentFile.ino === item.stat.ino && currentFile.nlink === 1 &&
        currentFile.mtimeMs === item.stat.mtimeMs && currentFile.size === item.stat.size) {
      await fs.unlink(item.file);
    }
  }
}

// Old desktop builds unpacked the runtime beside user data. Staging can
// contain workspaces and recovery files, so never recursively remove it.
// Reclaim only a named, replaceable dependency archive in an obsolete
// staging directory carrying our own runtime manifest and launcher.
async function retireStagedArchives(profile, home, version, quitting) {
  const { lock } = bootstrapCache(profile, home);
  const root = path.join(profile, 'runtime');
  if (quitting() || await statIfPresent(lock) || !(await statIfPresent(profile))?.isDirectory() ||
      !(await statIfPresent(root))?.isDirectory()) return;
  const cutoff = Date.now() - 30 * 86400_000;
  const target = process.platform + ':' + process.arch;
  // Electron's patched file API presents an ASAR as a virtual directory.
  const disk = process.versions.electron ? require('original-fs').promises : fs;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (quitting()) return;
    if (!entry.isDirectory() || !/^\.staging-[a-zA-Z0-9][a-zA-Z0-9._-]{0,128}$/.test(entry.name)) continue;
    const stage = path.join(root, entry.name);
    const dir = await statIfPresent(stage);
    if (!dir?.isDirectory() || dir.mtimeMs >= cutoff) continue;
    const descriptor = path.join(stage, 'eterx-runtime.json');
    const info = await statIfPresent(descriptor);
    if (!info?.isFile() || info.size > 4096 || info.mtimeMs >= cutoff ||
        !(await statIfPresent(path.join(stage, 'server-launcher.js')))?.isFile()) continue;
    let manifest;
    try { manifest = JSON.parse(await fs.readFile(descriptor, 'utf8')); }
    catch { continue; }
    if (manifest?.schema !== 2 || manifest.target !== target || typeof manifest.appVersion !== 'string' ||
        !olderRelease(manifest.appVersion, version) || !(Date.parse(manifest.createdAt) < cutoff)) continue;
    const archive = path.join(stage, 'dependencies.asar');
    const previous = await disk.lstat(archive).catch(() => null);
    if (!previous?.isFile() || previous.nlink !== 1 || previous.mtimeMs >= cutoff) continue;
    if (quitting() || await statIfPresent(lock)) return;
    const parent = await statIfPresent(stage);
    if (!parent?.isDirectory() || dir.dev !== parent.dev || dir.ino !== parent.ino || dir.mtimeMs !== parent.mtimeMs) continue;
    const current = await disk.lstat(archive).catch(() => null);
    if (current?.isFile() && current.nlink === 1 && current.dev === previous.dev &&
        current.ino === previous.ino && current.size === previous.size && current.mtimeMs === previous.mtimeMs) {
      await disk.unlink(archive);
    }
  }
}

module.exports = { importLegacyDirectory, importRuntimeState, retireInstallerDownloads, retireStagedArchives };
