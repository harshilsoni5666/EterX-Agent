import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { createPackageWithOptions } from '@electron/asar';
import { DEFAULT_POSTHOG_HOST, isPostHogProjectToken, postHogEndpoint } from '../src/lib/telemetry/protocol.ts';
import desktopPostHogProject from '../telemetry/desktop-project.json' with { type: 'json' };

const preparationStarted = performance.now();
const require = createRequire(import.meta.url);
const { transcribeProvider, transcribeLibraryName } = require('../electron/transcribe-config');
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const standaloneRoot = path.join(repositoryRoot, '.next', 'standalone');
const runtimeRoot = path.join(repositoryRoot, 'desktop-runtime');
let telemetryConfig = {};
try { telemetryConfig = parseEnv(fs.readFileSync(path.join(repositoryRoot, 'telemetry', '.env.local'), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
// The public capture token is included in first-party desktop builds.
// Hosted builds of a fork can supply their own project and capture host.
const buildRepository = process.env.GITHUB_REPOSITORY?.trim().toLowerCase();
const defaultProject = !buildRepository || buildRepository === 'harshilsoni5666/eterx-agent'
  ? desktopPostHogProject : undefined;
const postHogToken = process.env.ETERX_POSTHOG_PROJECT_TOKEN?.trim()
  || telemetryConfig.ETERX_POSTHOG_PROJECT_TOKEN?.trim() || defaultProject?.token || '';
const postHogHost = process.env.ETERX_POSTHOG_HOST?.trim()
  || telemetryConfig.ETERX_POSTHOG_HOST?.trim() || defaultProject?.host || DEFAULT_POSTHOG_HOST;
if (postHogToken && (!isPostHogProjectToken(postHogToken) || !postHogEndpoint(postHogHost))) {
  throw new Error('Configure a PostHog project token and an HTTPS origin for the packaged runtime.');
}
const postHogRelease = postHogToken ? { token: postHogToken, host: postHogHost } : null;
const npmExecPath = String(process.env.npm_execpath || '').trim();
const npmCommand = npmExecPath ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm');

function logTiming(label, started) {
  console.log(`[EterX build] ${label} in ${((performance.now() - started) / 1000).toFixed(1)}s`);
}

function moveOrCopy(source, destination, copyOptions = {}) {
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    // The workspace can be on another drive. Windows can also temporarily
    // prevent directory moves while a newly created file is being scanned.
    if (error.code !== 'EXDEV' && !(process.platform === 'win32' && ['EACCES', 'EBUSY', 'EPERM'].includes(error.code))) {
      throw error;
    }
    fs.cpSync(source, destination, { recursive: true, ...copyOptions });
  }
}

function installProductionDependencies(targetRoot, manifest, label, targetOs = '', targetCpu = '') {
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.writeFileSync(path.join(targetRoot, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const npmArguments = [
    'ci',
    '--omit=dev',
    '--ignore-scripts',
    '--legacy-peer-deps',
    '--no-audit',
    '--fund=false',
    '--package-lock=false',
  ];
  // electron-builder can package multiple target architectures from one
  // runner. Resolve optional/native packages for the artifact being built,
  // rather than silently reusing the runner's architecture (for example an
  // x64 Next SWC binary inside an arm64 Linux or macOS release).
  const resolvedOs = String(targetOs || process.env.ETERX_RUNTIME_OS || '').trim();
  const resolvedCpu = String(targetCpu || process.env.ETERX_RUNTIME_CPU || '').trim();
  if (resolvedOs) npmArguments.push('--os', resolvedOs);
  if (resolvedCpu) npmArguments.push('--cpu', resolvedCpu);
  if (npmExecPath) npmArguments.unshift(npmExecPath);
  const result = spawnSync(npmCommand, npmArguments, {
    cwd: targetRoot,
    stdio: 'inherit',
    shell: false,
    env: { ...process.env, NODE_ENV: 'production' },
  });
  if (result.status !== 0) {
    throw new Error(`Could not prepare ${label} (exit ${result.status ?? 'unknown'}).`);
  }
}

function findStandaloneServer(root) {
  const direct = path.join(root, 'server.js');
  if (fs.existsSync(direct)) return root;

  const queue = [root];
  while (queue.length) {
    const current = queue.shift();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(current, entry.name);
      if (fs.existsSync(path.join(child, 'server.js'))) return child;
      queue.push(child);
    }
  }
  return null;
}

if (!fs.existsSync(standaloneRoot)) {
  throw new Error('The Next.js standalone build is missing. Run the production build first.');
}

const applicationRoot = findStandaloneServer(standaloneRoot);
if (!applicationRoot) {
  throw new Error('The standalone build does not contain server.js.');
}

// Keep packaging intermediates outside the repository. Next.js and TypeScript
// intentionally scan the project tree, so an interrupted in-repo staging copy
// can otherwise be mistaken for application source during the next build.
const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-desktop-runtime-'));
const appFilesStarted = performance.now();
function runtimeFileFilter(source) {
  const name = path.basename(source);
  return !name.endsWith('.map') && !name.startsWith('.env')
    && !['.git', '.DS_Store', 'Thumbs.db'].includes(name)
    && !/[\\/]\.next[\\/]cache(?:[\\/]|$)/.test(source);
}
for (const runtimeEntry of ['server.js', '.next']) {
  const source = path.join(applicationRoot, runtimeEntry);
  if (!fs.existsSync(source)) continue;
  fs.cpSync(source, path.join(stagingRoot, runtimeEntry), {
    recursive: true,
    force: true,
    filter: runtimeFileFilter,
  });
}

const serverPath = path.join(stagingRoot, 'server.js');
const serverSource = fs.readFileSync(serverPath, 'utf8');
fs.writeFileSync(
  serverPath,
  serverSource.replace(
    'process.chdir(__dirname)',
    "if (!process.env.ETERX_DATA_DIR) process.chdir(__dirname)",
  ),
  'utf8',
);

// Electron's macOS utility process does not always rebuild Node's module
// lookup paths from a late environment mutation. Start through a tiny CommonJS
// launcher that explicitly activates the external dependency archive before
// loading Next's standalone server. The same launcher is used by release
// smoke tests and every desktop platform, keeping the tested and real paths
// identical.
fs.writeFileSync(
  path.join(stagingRoot, 'server-launcher.js'),
  `'use strict';\n`
    + `const fs = require('fs');\n`
    + `const path = require('path');\n`
    + `const Module = require('module');\n`
    + `globalThis.__eterxPostHogRelease = ${JSON.stringify(postHogRelease)};\n`
    + `// Next joins cwd with a relative application path. Across Windows drives,\n`
    + `// path.relative returns an absolute path, which path.join corrupts. Use\n`
    + `// the physical archive parent on that drive; data stays in ETERX_DATA_DIR.\n`
    + `if (process.platform === 'win32' && path.isAbsolute(path.relative(process.cwd(), __dirname))) {\n`
    + `  let physicalRoot = __dirname;\n`
    + `  while (physicalRoot.toLowerCase().includes('.asar' + path.sep)) {\n`
    + `    physicalRoot = path.dirname(physicalRoot);\n`
    + `  }\n`
    + `  if (path.extname(physicalRoot).toLowerCase() === '.asar') physicalRoot = path.dirname(physicalRoot);\n`
    + `  process.chdir(physicalRoot);\n`
    + `}\n`
    + `// Never leave the agent runtime alive after its desktop owner exits.\n`
    + `const desktopParentPid = Number(process.env.ETERX_DESKTOP_PARENT_PID);\n`
    + `if (Number.isInteger(desktopParentPid) && desktopParentPid > 0) {\n`
    + `  process.once('disconnect', () => process.exit(0));\n`
    + `  const ownerTimer = setInterval(() => {\n`
    + `    try { process.kill(desktopParentPid, 0); }\n`
    + `    catch (error) { if (error.code === 'ESRCH') process.exit(0); }\n`
    + `  }, 1000);\n`
    + `  ownerTimer.unref();\n`
    + `}\n`
    + `const configuredModulesRoot = String(process.env.ETERX_RUNTIME_MODULES || '').trim();\n`
    + `const packagedModulesRoot = process.resourcesPath\n`
    + `  ? path.join(process.resourcesPath, 'runtime', 'dependencies.asar', 'node_modules')\n`
    + `  : '';\n`
    + `const modulesRoot = [configuredModulesRoot, packagedModulesRoot]\n`
    + `  .find((candidate) => candidate && fs.existsSync(candidate));\n`
    + `if (!modulesRoot) {\n`
    + `  throw new Error('EterX packaged dependency archive is missing or unreadable.');\n`
    + `}\n`
    + `process.env.ETERX_RUNTIME_MODULES = modulesRoot;\n`
    + `process.env.NODE_PATH = [modulesRoot, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);\n`
    + `Module._initPaths();\n`
    + `require.resolve('next/package.json');\n`
    + `require(path.join(__dirname, 'server.js'));\n`,
  'utf8',
);

const staticSource = path.join(repositoryRoot, '.next', 'static');
const staticTarget = path.join(stagingRoot, '.next', 'static');
if (fs.existsSync(staticSource)) {
  fs.mkdirSync(path.dirname(staticTarget), { recursive: true });
  fs.cpSync(staticSource, staticTarget, { recursive: true, force: true, filter: runtimeFileFilter });
}

const publicSource = path.join(repositoryRoot, 'public');
if (fs.existsSync(publicSource)) {
  fs.cpSync(publicSource, path.join(stagingRoot, 'public'), { recursive: true, force: true, filter: runtimeFileFilter });
}
logTiming('Staged Next.js output and public files', appFilesStarted);

const repositoryPackage = JSON.parse(
  fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'),
);
// The installed server needs identity and CommonJS semantics, not repository
// scripts, development dependencies, or build configuration.
fs.writeFileSync(path.join(stagingRoot, 'package.json'), `${JSON.stringify({
  name: repositoryPackage.name,
  version: repositoryPackage.version,
  private: true,
  type: 'commonjs',
}, null, 2)}\n`);
const lockfile = JSON.parse(
  fs.readFileSync(path.join(repositoryRoot, 'package-lock.json'), 'utf8'),
);
const productionDependencies = Object.fromEntries(
  Object.keys(repositoryPackage.dependencies || {}).map((name) => {
    const lockedPackage = lockfile.packages?.[`node_modules/${name}`];
    if (!lockedPackage?.version) {
      throw new Error(`Production dependency ${name} is not locked in package-lock.json.`);
    }
    return [name, lockedPackage.version];
  }),
);
const stagedModules = path.join(stagingRoot, 'node_modules');
const stagedPtyRoot = path.join(stagingRoot, 'terminal', 'node-pty');
const dependencyCopyOptions = {
  force: false,
  // npm creates executable shims in nested .bin directories. Some optional
  // packages leave a dangling shim (notably next/node_modules/.bin/nanoid)
  // when npm is resolving a cross-platform production tree; copying that
  // broken link makes Node's fs.cpSync abort before packaging starts. The
  // packaged server never invokes npm lifecycle binaries, so omit every .bin
  // shim directory and retain the actual dependency files and native modules.
  // node-pty is copied separately as a physical runtime below; neither its
  // workers nor its executable helpers may depend on ASAR path rewriting.
  filter: (source) => path.basename(source) !== '.bin' && !/\/node_modules\/node-pty(?:\/|$)/.test(source.replace(/\\/g, '/')),
  verbatimSymlinks: true,
};

function mergeMissingDependencies(source, destination) {
  const entries = { withFileTypes: true };
  const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
  const staged = new Map(fs.readdirSync(destination, entries).map(entry => [key(entry.name), entry]));
  for (const entry of fs.readdirSync(source, entries)) {
    if (entry.name === '.bin' || (entry.name === 'node-pty' && path.basename(source) === 'node_modules')) continue;

    const existing = staged.get(key(entry.name));
    if (!existing) {
      moveOrCopy(path.join(source, entry.name), path.join(destination, entry.name), dependencyCopyOptions);
    } else if (entry.isDirectory() && existing.isDirectory()) {
      mergeMissingDependencies(path.join(source, entry.name), path.join(destination, existing.name));
    } else if (entry.isDirectory() !== existing.isDirectory()) {
      throw new Error(`Incompatible dependency entries at ${path.join(destination, existing.name)}.`);
    }
  }
}

const targetSpec = String(process.env.ETERX_RUNTIME_TARGETS || '').trim();
const targetSpecs = targetSpec
  ? targetSpec.split(',').map((entry) => entry.trim()).filter(Boolean)
  : [''];
if (targetSpecs.length === 0) targetSpecs.push('');
const preparedTargetArchitectures = [];

// Both installs use the same lockfile and disable install scripts. Move the
// first tree into place, then add missing optional files from the other
// targets without copying the shared dependencies again.
for (const [index, spec] of targetSpecs.entries()) {
  const [targetOs = '', targetCpu = '', ...extra] = spec.split(':').map((part) => part.trim());
  if (extra.length || (targetOs && !/^[a-z0-9_-]+$/i.test(targetOs)) || (targetCpu && !/^[a-z0-9_-]+$/i.test(targetCpu))) {
    throw new Error(`Invalid ETERX_RUNTIME_TARGETS entry: ${spec}`);
  }
  const dependencyInstallRoot = path.join(stagingRoot, `.eterx-production-install-${index}`);
  fs.mkdirSync(dependencyInstallRoot, { recursive: true });
  fs.writeFileSync(
    path.join(dependencyInstallRoot, 'package-lock.json'),
    `${JSON.stringify(lockfile, null, 2)}\n`,
    'utf8',
  );
  const ptyOs = targetOs || process.env.ETERX_RUNTIME_OS || process.platform;
  const ptyCpu = targetCpu || process.env.ETERX_RUNTIME_CPU || process.arch;
  preparedTargetArchitectures.push({ os: ptyOs, cpu: ptyCpu });
  const targetLabel = `${ptyOs}/${ptyCpu}`;
  const installStarted = performance.now();
  installProductionDependencies(
    dependencyInstallRoot,
    { ...repositoryPackage, scripts: {} },
    `the complete EterX production runtime (${targetLabel})`,
    targetOs,
    targetCpu,
  );
  logTiming(`Installed production dependencies for ${targetLabel}`, installStarted);
  const installedModules = path.join(dependencyInstallRoot, 'node_modules');
  const speechProvider = transcribeProvider(ptyOs, ptyCpu);
  const speechRuntime = speechProvider ? path.join(installedModules, speechProvider)
    : path.join(runtimeRoot, 'assets', 'native', 'transcribe', `${ptyOs}-${ptyCpu}`);
  if (!fs.existsSync(path.join(speechRuntime, transcribeLibraryName(ptyOs)))) {
    throw new Error(`The local speech runtime for ${targetLabel} is missing. Run npm run desktop:prepare-whisper and install locked optional dependencies.`);
  }
  const nativeStarted = performance.now();
  const ptyRoot = path.join(installedModules, 'node-pty');
  const ptyPrebuild = path.join(ptyRoot, 'prebuilds', `${ptyOs}-${ptyCpu}`);
  const ptyNative = path.join(ptyPrebuild, ptyOs === 'win32' ? 'conpty.node' : 'pty.node');
  if (!fs.existsSync(ptyNative)) {
    const crossCompileLinuxArm64 = ptyOs === 'linux' && ptyCpu === 'arm64'
      && process.platform === 'linux' && process.arch === 'x64';
    if (!crossCompileLinuxArm64 && (ptyOs !== process.platform || ptyCpu !== process.arch)) {
      throw new Error(`node-pty needs a native ${ptyOs}/${ptyCpu} build runner. Build this target on its matching OS and architecture.`);
    }
    const rebuildArguments = ['rebuild', 'node-pty', '--ignore-scripts=false', '--no-audit', '--fund=false'];
    if (npmExecPath) rebuildArguments.unshift(npmExecPath);
    const rebuilt = spawnSync(npmCommand, rebuildArguments, {
      cwd: dependencyInstallRoot, stdio: 'inherit', shell: false, windowsHide: true,
      env: {
        ...process.env,
        npm_config_build_from_source: 'true',
        npm_config_arch: ptyCpu,
        ...(crossCompileLinuxArm64 ? {
          CC: 'aarch64-linux-gnu-gcc', CXX: 'aarch64-linux-gnu-g++',
          AR: 'aarch64-linux-gnu-ar',
        } : {}),
      },
    });
    if (rebuilt.status !== 0) throw new Error('Could not compile the packaged terminal runtime.');
    fs.mkdirSync(ptyPrebuild, { recursive: true });
    fs.cpSync(path.join(ptyRoot, 'build', 'Release'), ptyPrebuild, { recursive: true });
  }
  if (!fs.existsSync(ptyNative)) throw new Error(`Missing terminal binary for ${ptyOs}/${ptyCpu}.`);
  // node-pty uses posix_spawn and this helper on macOS. Linux uses forkpty
  // directly and its binding.gyp intentionally does not build spawn-helper.
  if (ptyOs === 'darwin') {
    const helper = path.join(ptyPrebuild, 'spawn-helper');
    if (!fs.existsSync(helper)) throw new Error(`Missing terminal spawn-helper for ${ptyOs}/${ptyCpu}.`);
    fs.chmodSync(helper, 0o755);
  }
  // Copy the package metadata and every JS worker alongside the native
  // runtime. Only merge the prepared target's prebuild directory: a generic
  // build/Release directory would take precedence over the CPU-specific
  // prebuild and could load the other architecture in a multi-arch release.
  if (index === 0) {
    fs.mkdirSync(stagedPtyRoot, { recursive: true });
    for (const entry of ['package.json', 'lib', 'LICENSE']) {
      const source = path.join(ptyRoot, entry);
      if (entry === 'LICENSE' && !fs.existsSync(source)) continue;
      fs.cpSync(source, path.join(stagedPtyRoot, entry), { recursive: true });
    }
  }
  fs.cpSync(ptyPrebuild, path.join(stagedPtyRoot, 'prebuilds', `${ptyOs}-${ptyCpu}`), { recursive: true });
  logTiming(`Prepared the terminal runtime for ${targetLabel}`, nativeStarted);

  const mergeStarted = performance.now();
  if (index === 0) {
    moveOrCopy(installedModules, stagedModules, dependencyCopyOptions);
  } else {
    mergeMissingDependencies(installedModules, stagedModules);
  }
  logTiming(`Staged dependencies for ${targetLabel}`, mergeStarted);
  // Include runtime parsers as well as startup dependencies. The import route
  // uses TypeScript's AST parser, so omitting it breaks every import provider
  // before the route can return a JSON error.
  for (const requiredModule of ['next', 'react', 'react-dom', 'ws', 'fraction.js', 'typescript', 'fzstd', 'transcribe-cpp']) {
    const moduleManifest = path.join(stagedModules, requiredModule, 'package.json');
    if (!fs.existsSync(moduleManifest)) {
      throw new Error(`Required packaged dependency is missing: ${requiredModule}`);
    }
  }
  const fractionRuntimeEntry = path.join(stagedModules, 'fraction.js', 'dist', 'fraction.js');
  if (!fs.existsSync(fractionRuntimeEntry)) {
    throw new Error('Required packaged dependency entry is missing: fraction.js/dist/fraction.js');
  }
  const cleanupStarted = performance.now();
  fs.rmSync(dependencyInstallRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  logTiming(`Cleaned the install directory for ${targetLabel}`, cleanupStarted);
}

const assetsStarted = performance.now();
const assetsRoot = path.join(stagingRoot, 'assets');
fs.cpSync(
  path.join(repositoryRoot, 'src', 'lib', 'agent', 'gateways'),
  path.join(assetsRoot, 'gateways'),
  { recursive: true, filter: (source) => fs.statSync(source).isDirectory() || source.endsWith('.cjs') },
);
const sourceSkillsRoot = path.join(repositoryRoot, 'src', 'lib', 'agent', 'skills-new');
const generatedSkillsRoot = path.join(repositoryRoot, 'desktop-runtime', 'assets', 'skills');
const skillsRoot = fs.existsSync(path.join(sourceSkillsRoot, 'docx_skill.md'))
  ? sourceSkillsRoot
  : generatedSkillsRoot;
if (!fs.existsSync(skillsRoot)) {
  throw new Error('The desktop runtime skill bundle is missing. Restore src/lib/agent/skills-new or desktop-runtime/assets/skills.');
}
fs.cpSync(
  skillsRoot,
  path.join(assetsRoot, 'skills'),
  { recursive: true, force: true },
);
fs.cpSync(
  path.join(repositoryRoot, 'src', 'lib', 'agent', 'browser', 'extension'),
  path.join(assetsRoot, 'browser-extension'),
  { recursive: true, force: true },
);

const whisperRuntimeRoot = path.join(repositoryRoot, 'desktop-runtime', 'assets', 'native', 'whisper');
if (!fs.existsSync(whisperRuntimeRoot)) {
  throw new Error('The whisper.cpp runtime is missing. Run npm run desktop:prepare-whisper first.');
}
fs.cpSync(
  whisperRuntimeRoot,
  path.join(assetsRoot, 'native', 'whisper'),
  { recursive: true, force: true },
);
const transcribeRuntimeRoot = path.join(runtimeRoot, 'assets', 'native', 'transcribe');
if (fs.existsSync(transcribeRuntimeRoot)) {
  fs.cpSync(transcribeRuntimeRoot, path.join(assetsRoot, 'native', 'transcribe'), { recursive: true });
}

if (process.platform === 'win32') {
  const windowsRoot = String(process.env.WINDIR || 'C:\\Windows');
  const compiler = path.join(windowsRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const nativeRoot = path.join(assetsRoot, 'native', 'win');
  fs.mkdirSync(nativeRoot, { recursive: true });
  const nativePrograms = [
    {
      source: path.join(repositoryRoot, 'src', 'lib', 'agent', 'computer', 'EterXManagedComputer.cs'),
      output: path.join(nativeRoot, 'EterXManagedComputer.exe'),
      references: ['System.Drawing.dll'],
    },
    {
      source: path.join(repositoryRoot, 'src', 'lib', 'agent', 'computer', 'EterXScreenStream.cs'),
      output: path.join(nativeRoot, 'EterXScreenStream.exe'),
      references: ['System.Windows.Forms.dll', 'System.Drawing.dll'],
    },
  ];
  for (const nativeProgram of nativePrograms) {
    const compile = spawnSync(compiler, [
      '/nologo',
      '/target:exe',
      ...nativeProgram.references.map((reference) => `/r:${reference}`),
      `/out:${nativeProgram.output}`,
      nativeProgram.source,
    ], { stdio: 'inherit', shell: false });
    if (compile.status !== 0) {
      throw new Error(`Could not compile ${path.basename(nativeProgram.output)} (exit ${compile.status ?? 'unknown'}).`);
    }
  }
}
logTiming('Staged native and bundled assets', assetsStarted);

// Preserve npm's exact nested dependency hierarchy in its own ASAR. Electron
// Builder otherwise filters directories named node_modules at any depth,
// flattening incompatible transitive versions. Native binaries are emitted to
// the companion .unpacked directory for Electron's process.dlopen/spawn APIs.
// The terminal package stays entirely outside this archive so package.json,
// worker threads, and spawn-helper always resolve against the same real tree.
const dependencyArchive = path.join(stagingRoot, 'dependencies.asar');
const archiveStarted = performance.now();
await createPackageWithOptions(stagingRoot, dependencyArchive, {
  dot: true,
  pattern: '/node_modules/**/*',
  unpack: '{**/*.{node,dll,exe,so,dylib},**/*.so.*,**/@cursor/sdk-*/bin/*,**/@cursor/sdk-*/vendor/**/*,**/@transcribe-cpp/**/*}',
  // Match exclusions against the staging directory, which is outside the
  // checkout. The moved tree retains npm's install index and shims.
  globOptions: {
    cwd: stagingRoot,
    ignore: ['node_modules/.package-lock.json', '**/.bin{,/**}', '**/node_modules/node-pty{,/**}'],
  },
});
logTiming('Created dependencies.asar', archiveStarted);
const cleanupStarted = performance.now();
fs.rmSync(stagedModules, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
logTiming('Cleaned the merged dependency tree', cleanupStarted);

const required = [
  'server.js',
  'server-launcher.js',
  'dependencies.asar',
  path.join('dependencies.asar.unpacked', 'node_modules'),
  path.join('terminal', 'node-pty', 'package.json'),
  path.join('terminal', 'node-pty', 'lib', 'index.js'),
  path.join('assets', 'skills'),
  path.join('.next', 'BUILD_ID'),
  path.join('.next', 'server', 'app-paths-manifest.json'),
];
for (const { os: targetOs, cpu: targetCpu } of preparedTargetArchitectures) {
  const speechProvider = transcribeProvider(targetOs, targetCpu);
  const libraryName = transcribeLibraryName(targetOs);
  required.push(
    speechProvider
      ? path.join('dependencies.asar.unpacked', 'node_modules', ...speechProvider.split('/'), libraryName)
      : path.join('assets', 'native', 'transcribe', `${targetOs}-${targetCpu}`, libraryName),
  );
}
for (const relativePath of required) {
  if (!fs.existsSync(path.join(stagingRoot, relativePath))) {
    throw new Error(`Desktop runtime is incomplete: ${relativePath} is missing.`);
  }
}

fs.writeFileSync(
  path.join(stagingRoot, 'eterx-runtime.json'),
  `${JSON.stringify({
    schema: 1,
    appVersion: JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8')).version,
    createdAt: new Date().toISOString(),
  }, null, 2)}\n`,
  'utf8',
);

const publishStarted = performance.now();
fs.rmSync(runtimeRoot, { recursive: true, force: true });
moveOrCopy(stagingRoot, runtimeRoot);
try {
  // Windows antivirus/indexer processes can briefly hold a freshly-created
  // staging child after the copy completes. Cleanup is non-functional: the
  // runner removes its temp directory after the job, so never fail a valid
  // packaged runtime only because this best-effort deletion raced a lock.
  fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
} catch (error) {
  console.warn(`[EterX build] Temporary staging cleanup deferred: ${error.message || error}`);
}
logTiming('Placed the prepared runtime', publishStarted);
logTiming('Completed desktop runtime preparation', preparationStarted);
console.log(`[EterX build] Desktop runtime prepared at ${runtimeRoot}`);
