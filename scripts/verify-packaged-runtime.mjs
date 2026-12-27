import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { extractFile, getRawHeader, listPackage } from '@electron/asar';
import {
  findDisallowedDependencyEntry,
  inferArchiveTarget,
  isAllowedTargetTuple,
  isExcludedRuntimeArtifact,
  isPublicAssetAllowedForOs,
} from './runtime-target-utils.mjs';

const require = createRequire(import.meta.url);
const { transcribeProvider, transcribeLibraryName } = require('../electron/transcribe-config');
const searchRoot = path.resolve(process.argv[2] || 'dist');

function findArchives(root) {
  const archives = [];
  const queue = [root];
  while (queue.length) {
    const current = queue.shift();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(target);
      else if (entry.isFile() && entry.name === 'app.asar') archives.push(target);
    }
  }
  return archives;
}

function collectUnpackedFiles(archivePath) {
  const unpacked = [];
  const walkHeader = (node, prefix = '') => {
    if (!node || typeof node !== 'object' || !node.files) return;
    for (const [name, entry] of Object.entries(node.files)) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (entry.files) walkHeader(entry, relative);
      else if (entry.unpacked) unpacked.push(relative);
    }
  };
  walkHeader(getRawHeader(archivePath).header);
  return unpacked;
}

function walkFiles(root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  const queue = [root];
  while (queue.length) {
    const current = queue.shift();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  }
  return files;
}

function resolveArchiveTarget(archivePath) {
  const inferred = inferArchiveTarget(archivePath);
  if (inferred) return inferred;
  const configuredTargets = String(process.env.ETERX_RUNTIME_TARGETS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (configuredTargets.length === 1) {
    const [os, cpu] = configuredTargets[0].split(':');
    if (os && cpu) return { os, cpu };
  }
  return { os: process.platform, cpu: process.arch };
}

const archives = findArchives(searchRoot);
if (archives.length === 0) {
  throw new Error(`No packaged app.asar was found under ${searchRoot}.`);
}

const requiredFiles = [
  'runtime/server.js',
  'runtime/server-launcher.js',
  'runtime/.next/BUILD_ID',
  'runtime/.next/server/app/api/imports/route.js',
  'runtime/assets/skills',
];
const baseRequiredDependencies = [
  'node_modules/next/package.json',
  'node_modules/@swc/helpers/package.json',
  'node_modules/electron-updater/package.json',
  'node_modules/ws/package.json',
  'node_modules/complex.js/dist/complex.js',
  'node_modules/mathjs/lib/cjs/index.js',
  'node_modules/fraction.js/dist/fraction.js',
  'node_modules/typescript/lib/typescript.js',
  'node_modules/fzstd/package.json',
  'node_modules/transcribe-cpp/dist/index.js',
  'node_modules/@anthropic-ai/claude-agent-sdk/package.json',
  'node_modules/koffi/package.json',
];
const swcPackageByTarget = {
  'win32:x64': 'node_modules/@next/swc-win32-x64-msvc/package.json',
  'win32:arm64': 'node_modules/@next/swc-win32-arm64-msvc/package.json',
  'darwin:x64': 'node_modules/@next/swc-darwin-x64/package.json',
  'darwin:arm64': 'node_modules/@next/swc-darwin-arm64/package.json',
  'linux:x64': 'node_modules/@next/swc-linux-x64-gnu/package.json',
  'linux:arm64': 'node_modules/@next/swc-linux-arm64-gnu/package.json',
};
const forbiddenPrefixes = [
  'runtime/src/',
  'runtime/coding-agent/',
  'runtime/docs/',
  'runtime/node_modules/',
];
const forbiddenDependency = /(?:^|\/)(?:\.bin|node_modules\/node-pty)(?:\/|$)/;

for (const archive of archives) {
  const { os: targetOs, cpu: targetCpu } = resolveArchiveTarget(archive);
  const target = `${targetOs}:${targetCpu}`;
  const targetTuple = `${targetOs}-${targetCpu}`;
  const swcPackage = swcPackageByTarget[target];
  if (!swcPackage) throw new Error(`Unknown packaged runtime target ${target} for ${archive}`);
  const requiredDependencies = [...baseRequiredDependencies, swcPackage];

  const entries = new Set(
    listPackage(archive).map((entry) => entry.replaceAll('\\', '/').replace(/^\/+/, '')),
  );
  for (const required of requiredFiles) {
    if (![...entries].some((entry) => entry === required || entry.startsWith(`${required}/`))) {
      throw new Error(`${archive} is missing required packaged runtime entry: ${required}`);
    }
  }
  for (const forbidden of forbiddenPrefixes) {
    if ([...entries].some((entry) => entry.startsWith(forbidden))) {
      throw new Error(`${archive} exposes forbidden source content: ${forbidden}`);
    }
  }
  for (const entry of entries) {
    if (targetOs !== 'win32' && entry.startsWith('runtime/assets/native/win/')) {
      throw new Error(`${archive} (${target}) unexpectedly includes Windows helper: ${entry}`);
    }
    if (entry.startsWith('runtime/assets/native/transcribe/')) {
      const tuple = entry.slice('runtime/assets/native/transcribe/'.length).split('/')[0];
      if (tuple && !isAllowedTargetTuple(tuple, targetOs, targetCpu)) {
        throw new Error(`${archive} (${target}) unexpectedly includes foreign transcribe runtime: ${entry}`);
      }
    }
    if (entry.startsWith('runtime/public/')) {
      const relativePublic = entry.slice('runtime/public/'.length);
      if (relativePublic && !isPublicAssetAllowedForOs(relativePublic, targetOs)) {
        throw new Error(`${archive} (${target}) unexpectedly includes foreign OS public asset: ${entry}`);
      }
    }
    if (entry.startsWith('runtime/') && isExcludedRuntimeArtifact(path.basename(entry))) {
      throw new Error(`${archive} (${target}) unexpectedly includes debug/map artifact: ${entry}`);
    }
  }

  const resourcesRoot = path.dirname(archive);
  if (targetOs !== 'win32' && fs.existsSync(path.join(resourcesRoot, 'icon.ico'))) {
    throw new Error(`${resourcesRoot} (${target}) unexpectedly includes Windows icon.ico.`);
  }
  const dependencyArchive = path.join(resourcesRoot, 'runtime', 'dependencies.asar');
  if (!fs.existsSync(dependencyArchive)) {
    throw new Error(`${archive} is missing its external dependency archive.`);
  }
  const unpackedDependenciesRoot = path.join(resourcesRoot, 'runtime', 'dependencies.asar.unpacked');
  if (!fs.existsSync(path.join(unpackedDependenciesRoot, 'node_modules'))) {
    throw new Error(`${archive} is missing its unpacked native dependency tree at ${unpackedDependenciesRoot}.`);
  }
  const dependencyEntries = new Set(
    listPackage(dependencyArchive).map((entry) => entry.replaceAll('\\', '/').replace(/^\/+/, '')),
  );
  const excludedEntry = [...dependencyEntries].find((entry) =>
    entry === 'node_modules/.package-lock.json' || forbiddenDependency.test(entry),
  );
  if (excludedEntry) {
    throw new Error(`${dependencyArchive} contains an excluded dependency entry: ${excludedEntry}`);
  }
  for (const entry of dependencyEntries) {
    const violation = findDisallowedDependencyEntry(entry, targetOs, targetCpu);
    if (violation) {
      throw new Error(`${dependencyArchive} (${target}) contains disallowed entry (${violation}): ${entry}`);
    }
  }
  for (const diskFile of walkFiles(unpackedDependenciesRoot)) {
    const rel = path.relative(unpackedDependenciesRoot, diskFile).replaceAll('\\', '/');
    const violation = findDisallowedDependencyEntry(rel, targetOs, targetCpu);
    if (violation) {
      throw new Error(`${unpackedDependenciesRoot} (${target}) contains disallowed file (${violation}): ${rel}`);
    }
  }
  for (const required of requiredDependencies) {
    if (!dependencyEntries.has(required)) {
      throw new Error(`${dependencyArchive} (${target}) is missing required dependency entry: ${required}`);
    }
  }
  for (const unpackedEntry of collectUnpackedFiles(dependencyArchive)) {
    const diskPath = path.join(unpackedDependenciesRoot, ...unpackedEntry.split('/'));
    if (!fs.existsSync(diskPath)) {
      throw new Error(`${unpackedDependenciesRoot} is missing unpacked dependency file: ${unpackedEntry}`);
    }
  }
  for (const unpackedAppEntry of collectUnpackedFiles(archive)) {
    const diskPath = path.join(resourcesRoot, 'app.asar.unpacked', ...unpackedAppEntry.split('/'));
    if (!fs.existsSync(diskPath)) {
      throw new Error(`${resourcesRoot} is missing unpacked app file: ${unpackedAppEntry}`);
    }
  }

  const whisperRuntimeRoot = path.join(resourcesRoot, 'runtime', 'assets', 'native', 'whisper');
  if (!fs.existsSync(whisperRuntimeRoot)) {
    throw new Error(`${resourcesRoot} is missing whisper runtime directory: ${whisperRuntimeRoot}`);
  }
  for (const entry of fs.readdirSync(whisperRuntimeRoot, { withFileTypes: true })) {
    if (entry.name === 'models' || /\.(?:ggml|bin)$/i.test(entry.name)) {
      throw new Error(`${resourcesRoot} unexpectedly bundles a Whisper model: ${path.join(whisperRuntimeRoot, entry.name)}`);
    }
    if (entry.isDirectory() && entry.name !== targetTuple) {
      throw new Error(`${resourcesRoot} (${target}) unexpectedly includes foreign whisper runtime directory: ${entry.name}`);
    }
  }
  const whisperServerPath = path.join(
    whisperRuntimeRoot,
    targetTuple,
    targetOs === 'win32' ? 'whisper-server.exe' : 'whisper-server',
  );
  if (!fs.existsSync(whisperServerPath)) {
    throw new Error(`${resourcesRoot} is missing whisper-server for ${target}: ${whisperServerPath}`);
  }

  const terminalRoot = path.join(resourcesRoot, 'runtime', 'terminal');
  const terminalPrebuildsRoot = path.join(terminalRoot, 'node-pty', 'prebuilds');
  if (!fs.existsSync(terminalPrebuildsRoot)) {
    throw new Error(`${resourcesRoot} is missing terminal prebuilds directory: ${terminalPrebuildsRoot}`);
  }
  for (const entry of fs.readdirSync(terminalPrebuildsRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== targetTuple) {
      throw new Error(`${resourcesRoot} (${target}) unexpectedly includes foreign node-pty prebuild: ${entry.name}`);
    }
  }
  for (const diskFile of walkFiles(terminalRoot)) {
    if (isExcludedRuntimeArtifact(path.basename(diskFile))) {
      throw new Error(`${resourcesRoot} (${target}) unexpectedly includes terminal debug/map artifact: ${diskFile}`);
    }
  }
  const ptyNativePath = path.join(terminalPrebuildsRoot, targetTuple, targetOs === 'win32' ? 'conpty.node' : 'pty.node');
  if (!fs.existsSync(ptyNativePath)) {
    throw new Error(`${resourcesRoot} (${target}) is missing node-pty binary: ${ptyNativePath}`);
  }
  if (targetOs === 'darwin') {
    const spawnHelperPath = path.join(terminalPrebuildsRoot, targetTuple, 'spawn-helper');
    if (!fs.existsSync(spawnHelperPath)) {
      throw new Error(`${resourcesRoot} (${target}) is missing node-pty spawn-helper: ${spawnHelperPath}`);
    }
  }

  const provider = transcribeProvider(targetOs, targetCpu);
  const libraryName = transcribeLibraryName(targetOs);
  if (provider) {
    const libraryPath = path.join(unpackedDependenciesRoot, 'node_modules', ...provider.split('/'), libraryName);
    const contractPath = path.join(unpackedDependenciesRoot, 'node_modules', ...provider.split('/'), 'contract.json');
    if (!fs.existsSync(libraryPath) || !fs.existsSync(contractPath)) {
      throw new Error(`${resourcesRoot} is missing the unpacked ${provider} speech runtime for ${target}.`);
    }
  } else if (targetOs === 'win32' && targetCpu === 'arm64') {
    const armLibraryPath = path.join(resourcesRoot, 'app.asar.unpacked', 'runtime', 'assets', 'native', 'transcribe', 'win32-arm64', libraryName);
    if (!fs.existsSync(armLibraryPath)) {
      throw new Error(`${resourcesRoot} is missing the unpacked win32-arm64 speech library: ${armLibraryPath}`);
    }
  }
  const koffiCandidates = [
    path.join(unpackedDependenciesRoot, 'node_modules', '@koromix', `koffi-${targetOs}-${targetCpu}`, `${targetOs}_${targetCpu}`, 'koffi.node'),
    path.join(unpackedDependenciesRoot, 'node_modules', 'koffi', 'build', 'koffi', `${targetOs}_${targetCpu}`, 'koffi.node'),
  ];
  if (!koffiCandidates.some((candidate) => fs.existsSync(candidate))) {
    throw new Error(`${resourcesRoot} is missing the unpacked koffi native addon for ${target}.`);
  }
  if (targetOs === 'win32') {
    for (const helperExe of ['EterXManagedComputer.exe', 'EterXScreenStream.exe']) {
      const helperPath = path.join(resourcesRoot, 'app.asar.unpacked', 'runtime', 'assets', 'native', 'win', helperExe);
      if (!fs.existsSync(helperPath)) {
        throw new Error(`${resourcesRoot} is missing unpacked Windows helper executable: ${helperPath}`);
      }
    }
  }

  const launcherSource = extractFile(archive, path.join('runtime', 'server-launcher.js')).toString('utf8');
  for (const contractToken of ['ETERX_RUNTIME_MODULES', 'Module._initPaths()', "require.resolve('next/package.json')"]) {
    if (!launcherSource.includes(contractToken)) {
      throw new Error(`${archive} has an invalid packaged runtime launcher; missing ${contractToken}.`);
    }
  }
  console.log(`[EterX release] Verified clean ${target} packaged runtime contract: ${archive}`);
}
