import fs from 'node:fs';
import path from 'node:path';

export const BUILDER_OS_BY_PLATFORM = Object.freeze({
  win32: 'win',
  darwin: 'mac',
  linux: 'linux',
});

export function targetDirectoryName(targetOs, targetCpu) {
  const builderOs = BUILDER_OS_BY_PLATFORM[targetOs];
  if (!builderOs || !['x64', 'arm64'].includes(targetCpu)) {
    throw new Error(`Unsupported desktop runtime target: ${targetOs}/${targetCpu}`);
  }
  return `${builderOs}-${targetCpu}`;
}

export function inferArchiveTarget(archivePath) {
  const parts = path.resolve(archivePath).split(path.sep).map((segment) => segment.toLowerCase());
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const segment = parts[index];
    if (segment === 'win-unpacked' || segment === 'win-x64-unpacked') return { os: 'win32', cpu: 'x64' };
    if (segment === 'win-arm64-unpacked') return { os: 'win32', cpu: 'arm64' };
    if (segment === 'mac' || segment === 'mac-x64') return { os: 'darwin', cpu: 'x64' };
    if (segment === 'mac-arm64') return { os: 'darwin', cpu: 'arm64' };
    if (segment === 'linux-unpacked' || segment === 'linux-x64-unpacked') return { os: 'linux', cpu: 'x64' };
    if (segment === 'linux-arm64-unpacked') return { os: 'linux', cpu: 'arm64' };
  }
  return null;
}

const KNOWN_OS_TOKENS = new Set([
  'win32',
  'darwin',
  'linux',
  'linuxmusl',
  'musl',
  'freebsd',
  'openbsd',
  'netbsd',
  'sunos',
  'android',
  'aix',
]);

const KNOWN_ARCH_TOKENS = new Set([
  'x64+arm64',
  'arm64+x64',
  'x64',
  'arm64',
  'ia32',
  'armhf',
  'arm',
  'loong64',
  'riscv64d',
  'riscv64',
  'ppc64le',
  'ppc64',
  's390x',
  'wasm32',
]);

const SCOPED_NATIVE_PACKAGE_PREFIXES = [
  '@next/swc-',
  '@img/sharp-',
  '@koromix/koffi-',
  '@transcribe-cpp/',
  '@cursor/sdk-',
  '@napi-rs/canvas-',
  '@esbuild/',
  '@tailwindcss/oxide-',
  '@unrs/resolver-binding-',
];

const UNSCOPED_NATIVE_PACKAGE_PREFIXES = [
  'lightningcss-',
];

export const UNUSED_CLAUDE_BINARY_PACKAGE = /^@anthropic-ai\/claude-agent-sdk-(?:win32|darwin|linux)(?:-|$)/i;

function normalizeOsToken(token) {
  const lower = token.toLowerCase();
  if (lower === 'linuxmusl' || lower === 'musl') return 'linux';
  return lower;
}

function osMatchesTarget(osToken, targetOs) {
  return normalizeOsToken(osToken) === targetOs;
}

function archMatchesTarget(archToken, targetCpu) {
  const lower = archToken.toLowerCase();
  if (lower === 'x64+arm64' || lower === 'arm64+x64' || lower === 'universal' || lower === 'wasm32') return true;
  return lower === targetCpu;
}

export function isAllowedTargetTuple(tuple, targetOs, targetCpu) {
  const match = /^([a-z0-9]+)[-_]([a-z0-9+]+)(?:[-_].*)?$/i.exec(tuple);
  if (!match) return true;
  const osToken = match[1].toLowerCase();
  const archToken = match[2].toLowerCase();
  if (!KNOWN_OS_TOKENS.has(osToken) || !KNOWN_ARCH_TOKENS.has(archToken)) return true;
  return osMatchesTarget(osToken, targetOs) && archMatchesTarget(archToken, targetCpu);
}

export function isUnusedNativeBinaryPackage(packageName) {
  return UNUSED_CLAUDE_BINARY_PACKAGE.test(packageName);
}

export function isForeignNativePackage(packageName, targetOs, targetCpu) {
  if (isUnusedNativeBinaryPackage(packageName)) return true;
  const prefix = SCOPED_NATIVE_PACKAGE_PREFIXES.find((candidate) => packageName.startsWith(candidate))
    || UNSCOPED_NATIVE_PACKAGE_PREFIXES.find((candidate) => packageName.startsWith(candidate));
  if (!prefix) return false;
  let suffix = packageName.slice(prefix.length).toLowerCase();
  if (prefix === '@img/sharp-' && suffix.startsWith('libvips-')) {
    suffix = suffix.slice('libvips-'.length);
  }
  return !isAllowedTargetTuple(suffix, targetOs, targetCpu);
}

export function isExcludedRuntimeArtifact(fileName) {
  const lower = fileName.toLowerCase();
  return lower.endsWith('.map') || lower.endsWith('.pdb') || lower.endsWith('.dsym');
}

export function isPublicAssetAllowedForOs(relativePath, targetOs) {
  const normalized = relativePath.replaceAll('\\', '/').toLowerCase();
  if (normalized === 'icon.icns' && targetOs !== 'darwin') return false;
  if (normalized === 'icon.ico' && targetOs !== 'win32') return false;
  return true;
}

export function findDisallowedDependencyEntry(entryPath, targetOs, targetCpu) {
  const normalized = entryPath.replaceAll('\\', '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  const fileName = parts[parts.length - 1] || '';

  if (isExcludedRuntimeArtifact(fileName)) {
    return `debug or source-map artifact (${fileName})`;
  }
  if (parts.some((segment) => segment.toLowerCase().endsWith('.dsym'))) {
    return 'macOS dSYM debug bundle';
  }

  for (let index = 0; index < parts.length; index += 1) {
    const segment = parts[index];
    if (segment === 'node_modules' && index + 1 < parts.length) {
      const next = parts[index + 1];
      if (next.startsWith('@') && index + 2 < parts.length) {
        const pkgName = `${next}/${parts[index + 2]}`;
        if (isUnusedNativeBinaryPackage(pkgName)) {
          return `unused Claude SDK binary package (${pkgName})`;
        }
        if (isForeignNativePackage(pkgName, targetOs, targetCpu)) {
          return `foreign OS/arch package (${pkgName})`;
        }
      } else if (isForeignNativePackage(next, targetOs, targetCpu)) {
        return `foreign OS/arch package (${next})`;
      }
    }
    if (segment === 'prebuilds' && index + 1 < parts.length) {
      const tuple = parts[index + 1];
      if (!isAllowedTargetTuple(tuple, targetOs, targetCpu)) {
        return `foreign prebuild (${tuple})`;
      }
    }
    if (segment === 'koffi' && parts[index + 1] === 'build' && parts[index + 2] === 'koffi' && index + 3 < parts.length) {
      const tuple = parts[index + 3];
      if (!isAllowedTargetTuple(tuple, targetOs, targetCpu)) {
        return `foreign koffi binary (${tuple})`;
      }
    }
  }
  return null;
}

export function pruneTargetDependencies(modulesRoot, targetOs, targetCpu) {
  const stats = {
    removedPackages: 0,
    removedPrebuilds: 0,
    removedDebugFiles: 0,
    removedShims: 0,
  };

  function pruneNodeModulesDir(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.name === '.bin' || entry.name === '.package-lock.json') {
        fs.rmSync(fullPath, { recursive: true, force: true });
        stats.removedShims += 1;
        continue;
      }
      if (entry.name === 'node-pty' && entry.isDirectory()) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        stats.removedShims += 1;
        continue;
      }
      if (entry.name.startsWith('@') && entry.isDirectory()) {
        let scopedEntries;
        try {
          scopedEntries = fs.readdirSync(fullPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scoped of scopedEntries) {
          const pkgPath = path.join(fullPath, scoped.name);
          const pkgName = `${entry.name}/${scoped.name}`;
          if (isForeignNativePackage(pkgName, targetOs, targetCpu)) {
            fs.rmSync(pkgPath, { recursive: true, force: true });
            stats.removedPackages += 1;
            continue;
          }
          if (scoped.isDirectory()) prunePackageContents(pkgPath);
        }
        try {
          if (fs.readdirSync(fullPath).length === 0) fs.rmdirSync(fullPath);
        } catch {
          // Leave directory if unreadable or raced.
        }
        continue;
      }
      if (isForeignNativePackage(entry.name, targetOs, targetCpu)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        stats.removedPackages += 1;
        continue;
      }
      if (entry.isDirectory()) prunePackageContents(fullPath);
    }
  }

  function prunePackageContents(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const baseName = path.basename(dir);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.name === 'node_modules' && entry.isDirectory()) {
        pruneNodeModulesDir(fullPath);
        continue;
      }
      if (entry.isDirectory() && entry.name.toLowerCase().endsWith('.dsym')) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        stats.removedDebugFiles += 1;
        continue;
      }
      if (!entry.isDirectory() && isExcludedRuntimeArtifact(entry.name)) {
        fs.rmSync(fullPath, { force: true });
        stats.removedDebugFiles += 1;
        continue;
      }
      if (entry.isDirectory() && entry.name === 'prebuilds') {
        pruneTupleSubdirs(fullPath);
        continue;
      }
      if (entry.isDirectory() && baseName === 'build' && entry.name === 'koffi' && path.basename(path.dirname(dir)) === 'koffi') {
        pruneTupleSubdirs(fullPath);
        continue;
      }
      if (entry.isDirectory()) prunePackageContents(fullPath);
    }
  }

  function pruneTupleSubdirs(containerDir) {
    let entries;
    try {
      entries = fs.readdirSync(containerDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(containerDir, entry.name);
      if (entry.isDirectory() && !isAllowedTargetTuple(entry.name, targetOs, targetCpu)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        stats.removedPrebuilds += 1;
        continue;
      }
      if (entry.isDirectory()) prunePackageContents(fullPath);
    }
  }

  pruneNodeModulesDir(modulesRoot);
  return stats;
}
