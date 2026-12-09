import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { extractFile, getRawHeader, listPackage } from '@electron/asar';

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
const requiredDependencies = [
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
const configuredTargets = String(process.env.ETERX_RUNTIME_TARGETS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
for (const target of configuredTargets) {
  const swcPackage = swcPackageByTarget[target];
  if (!swcPackage) throw new Error(`Unknown ETERX_RUNTIME_TARGETS entry: ${target}`);
  requiredDependencies.push(swcPackage);
}
const verifiedTargets = configuredTargets.length
  ? configuredTargets
  : [`${process.platform}:${process.arch}`];
const forbiddenPrefixes = [
  'runtime/src/',
  'runtime/coding-agent/',
  'runtime/docs/',
  'runtime/node_modules/',
];
const forbiddenDependency = /(?:^|\/)(?:\.bin|node_modules\/node-pty)(?:\/|$)/;

for (const archive of archives) {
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
  const resourcesRoot = path.dirname(archive);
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
  const excludedEntry = [...dependencyEntries].find(entry =>
    entry === 'node_modules/.package-lock.json' || forbiddenDependency.test(entry),
  );
  if (excludedEntry) {
    throw new Error(`${dependencyArchive} contains an excluded dependency entry: ${excludedEntry}`);
  }
  for (const required of requiredDependencies) {
    if (!dependencyEntries.has(required)) {
      throw new Error(`${dependencyArchive} is missing required dependency entry: ${required}`);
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
  const whisperModelPath = path.join(resourcesRoot, 'runtime', 'assets', 'native', 'whisper', 'models', 'ggml-large-v3-q5_0.bin');
  if (!fs.existsSync(whisperModelPath)) {
    throw new Error(`${resourcesRoot} is missing the bundled Whisper model: ${whisperModelPath}`);
  }
  for (const target of verifiedTargets) {
    const [targetOs, targetCpu] = target.split(':');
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
    const whisperServerPath = path.join(
      resourcesRoot,
      'runtime',
      'assets',
      'native',
      'whisper',
      `${targetOs}-${targetCpu}`,
      targetOs === 'win32' ? 'whisper-server.exe' : 'whisper-server',
    );
    if (!fs.existsSync(whisperServerPath)) {
      throw new Error(`${resourcesRoot} is missing whisper-server for ${target}: ${whisperServerPath}`);
    }
    if (targetOs === 'win32') {
      for (const helperExe of ['EterXManagedComputer.exe', 'EterXScreenStream.exe']) {
        const helperPath = path.join(resourcesRoot, 'app.asar.unpacked', 'runtime', 'assets', 'native', 'win', helperExe);
        if (!fs.existsSync(helperPath)) {
          throw new Error(`${resourcesRoot} is missing unpacked Windows helper executable: ${helperPath}`);
        }
      }
    }
  }
  const launcherSource = extractFile(archive, path.join('runtime', 'server-launcher.js')).toString('utf8');
  for (const contractToken of ['ETERX_RUNTIME_MODULES', 'Module._initPaths()', "require.resolve('next/package.json')"]) {
    if (!launcherSource.includes(contractToken)) {
      throw new Error(`${archive} has an invalid packaged runtime launcher; missing ${contractToken}.`);
    }
  }
  console.log(`[EterX release] Verified packaged runtime contract: ${archive}`);
}
