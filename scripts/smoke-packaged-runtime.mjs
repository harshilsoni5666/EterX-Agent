import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { TRANSCRIBE_VERSION, transcribeProvider, transcribeLibraryName } = require('../electron/transcribe-config');
const searchRoot = path.resolve(process.argv[2] || 'dist');

function findArchive(root) {
  // Exercise the host architecture when a runner packages multiple targets.
  const preferredDirectories = {
    win32: process.arch === 'arm64'
      ? ['win-arm64-unpacked', 'win-unpacked']
      : ['win-unpacked', 'win-arm64-unpacked'],
    darwin: process.arch === 'arm64' ? ['mac-arm64', 'mac'] : ['mac', 'mac-arm64'],
    linux: process.arch === 'arm64'
      ? ['linux-arm64-unpacked', 'linux-unpacked']
      : ['linux-unpacked', 'linux-arm64-unpacked'],
  }[process.platform] || [];
  for (const directory of preferredDirectories) {
    const preferredRoot = path.join(root, directory);
    if (!fs.existsSync(preferredRoot)) continue;
    const queue = [preferredRoot];
    while (queue.length) {
      const current = queue.shift();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const target = path.join(current, entry.name);
        if (entry.isDirectory()) queue.push(target);
        else if (entry.isFile() && entry.name === 'app.asar') return target;
      }
    }
  }
  const queue = [root];
  while (queue.length) {
    const current = queue.shift();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(target);
      else if (entry.isFile() && entry.name === 'app.asar') return target;
    }
  }
  throw new Error(`No packaged app.asar was found under ${root}.`);
}

function getElectronBinary(archive) {
  const resourcesRoot = path.dirname(archive);
  const packagedRoot = path.dirname(resourcesRoot);
  const executable = process.platform === 'win32'
    ? path.join(packagedRoot, 'EterX.exe')
    : process.platform === 'darwin'
      ? path.join(packagedRoot, 'MacOS', 'EterX')
      : path.join(packagedRoot, 'eterx');
  if (!fs.existsSync(executable)) {
    throw new Error(`Packaged Electron executable is missing: ${executable}`);
  }
  return executable;
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function request(port, options = {}) {
  return new Promise((resolve) => {
    const body = options.body ? JSON.stringify(options.body) : '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: options.path || '/',
      method: options.method || 'GET',
      headers: body ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      } : undefined,
    }, (response) => {
      let responseBody = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { responseBody = `${responseBody}${chunk}`.slice(-12000); });
      response.on('end', () => resolve({
        statusCode: response.statusCode || 0,
        body: responseBody,
      }));
    });
    req.setTimeout(options.timeoutMs || 1500, () => {
      req.destroy();
      resolve({ statusCode: 0, body: '' });
    });
    req.once('error', () => resolve({ statusCode: 0, body: '' }));
    if (body) req.write(body);
    req.end();
  });
}

const archive = findArchive(searchRoot);
const electronBinary = getElectronBinary(archive);
const serverEntry = path.join(archive, 'runtime', 'server-launcher.js');
const modulesRoot = path.join(path.dirname(archive), 'runtime', 'dependencies.asar', 'node_modules');
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-release-smoke-'));
const port = await reservePort();
let output = '';

function stopChild() {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill();
    setTimeout(resolve, 5000);
  });
}

const child = spawn(electronBinary, [serverEntry], {
  cwd: stateRoot,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ETERX_APP_ROOT: path.join(archive, 'runtime'),
    ETERX_DATA_DIR: stateRoot,
    ETERX_RUNTIME_MODULES: modulesRoot,
    ETERX_PORT: String(port),
    HOSTNAME: '127.0.0.1',
    NODE_ENV: 'production',
    NODE_PATH: [modulesRoot, process.env.NODE_PATH].filter(Boolean).join(path.delimiter),
    PORT: String(port),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-12000); });
child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-12000); });

let ready = false;
const deadline = Date.now() + 90000;
while (!ready && child.exitCode === null && Date.now() < deadline) {
  const rootResponse = await request(port);
  ready = rootResponse.statusCode > 0 && rootResponse.statusCode < 500;
  if (!ready) await new Promise((resolve) => setTimeout(resolve, 500));
}

if (!ready) {
  await stopChild();
  fs.rmSync(stateRoot, { recursive: true, force: true });
  throw new Error(`Packaged EterX runtime did not become ready.\n${output}`);
}

// Loading this route imports the complete agent registry and its dynamic tool
// dependency graph. GET is intentionally unsupported (405), so the check
// validates module loading without starting an external agent run.
const agentResponse = await request(port, {
  path: '/api/agent/start',
  method: 'GET',
  timeoutMs: 90000,
});

// The desktop UI polls this route continuously. It imports mathjs, cheerio,
// and their version-sensitive nested dependencies, so any 500 here blocks the
// installer even when the root page and start route are healthy.
const pollResponse = await request(port, {
  path: '/api/agent/poll?chatId=eterx-package-smoke&after=-1',
  method: 'GET',
  timeoutMs: 90000,
});

await stopChild();
fs.rmSync(stateRoot, { recursive: true, force: true });

if (agentResponse.statusCode !== 405) {
  throw new Error(
    `Packaged agent route failed its dependency smoke check `
    + `(expected 405, received ${agentResponse.statusCode}).\n`
    + `${agentResponse.body}\n${output}`,
  );
}
if (pollResponse.statusCode === 0 || pollResponse.statusCode >= 500) {
  throw new Error(
    `Packaged polling route failed its dependency smoke check `
    + `(received ${pollResponse.statusCode}).\n`
    + `${pollResponse.body}\n${output}`,
  );
}
console.log(`[EterX release] Packaged UI and agent dependency graph passed on port ${port}.`);

const resourcesRoot = path.dirname(archive);
const speechBinding = path.join(resourcesRoot, 'runtime', 'dependencies.asar', 'node_modules', 'transcribe-cpp', 'dist', 'index.js');
const speechProvider = transcribeProvider(process.platform, process.arch);
const speechLibraryName = transcribeLibraryName(process.platform);
const speechLibrary = speechProvider
  ? path.join(resourcesRoot, 'runtime', 'dependencies.asar.unpacked', 'node_modules', ...speechProvider.split('/'), speechLibraryName)
  : process.platform === 'win32' && process.arch === 'arm64'
    ? path.join(resourcesRoot, 'app.asar.unpacked', 'runtime', 'assets', 'native', 'transcribe', 'win32-arm64', speechLibraryName)
    : null;

if (speechLibrary) {
  if (!fs.existsSync(speechLibrary)) {
    throw new Error(`Packaged speech library is missing for ${process.platform}/${process.arch}: ${speechLibrary}`);
  }
  const speechEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ETERX_TRANSCRIBE_BINDING: pathToFileURL(speechBinding).href,
    ETERX_TRANSCRIBE_EXPECTED_VERSION: TRANSCRIBE_VERSION,
    TRANSCRIBE_LIBRARY: speechLibrary,
    TRANSCRIBE_BACKENDS: 'cpu',
  };
  const libraryDir = path.dirname(speechLibrary);
  if (process.platform === 'linux') {
    speechEnv.LD_LIBRARY_PATH = [libraryDir, speechEnv.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter);
  } else if (process.platform === 'darwin') {
    speechEnv.DYLD_LIBRARY_PATH = [libraryDir, speechEnv.DYLD_LIBRARY_PATH].filter(Boolean).join(path.delimiter);
  } else if (process.platform === 'win32') {
    const pathKey = Object.keys(speechEnv).find((key) => key.toLowerCase() === 'path') || 'PATH';
    speechEnv[pathKey] = [libraryDir, speechEnv[pathKey]].filter(Boolean).join(path.delimiter);
  }

  const speechCheck = await new Promise((resolve) => {
    const childProcess = spawn(
      electronBinary,
      [
        '--input-type=module',
        '-e',
        [
          "const mod = await import(process.env.ETERX_TRANSCRIBE_BINDING);",
          "const info = mod.version();",
          "if (info.version !== process.env.ETERX_TRANSCRIBE_EXPECTED_VERSION) {",
          "  throw new Error(`Unexpected transcribe.cpp version: ${info.version}`);",
          "}",
          "const backends = await mod.getAvailableBackendsAsync();",
          "if (!Array.isArray(backends) || backends.length === 0) {",
          "  throw new Error('transcribe.cpp reported no compute backends.');",
          "}",
          "console.log(JSON.stringify({ version: info.version, backends: backends.map((b) => b.name || b.kind) }));",
        ].join('\n'),
      ],
      { env: speechEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      childProcess.kill();
      resolve({ status: null, stdout, stderr: `${stderr}\nTimed out loading transcribe.cpp`.trim() });
    }, 30000);
    childProcess.stdout.on('data', (chunk) => { stdout += chunk; });
    childProcess.stderr.on('data', (chunk) => { stderr += chunk; });
    childProcess.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });

  if (speechCheck.status !== 0) {
    throw new Error(
      `Packaged speech runtime smoke check failed (exit ${speechCheck.status ?? 'timeout'}).\n`
      + `${speechCheck.stdout}\n${speechCheck.stderr}`,
    );
  }
  console.log(`[EterX release] Packaged speech runtime passed: ${speechCheck.stdout.trim()}`);
}
