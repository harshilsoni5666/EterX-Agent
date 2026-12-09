'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { transcribeProvider, transcribeLibraryName } = require('./transcribe-config');

const LOAD_TIMEOUT_MS = 180_000;
const RUNTIME_MISSING_ERROR_PATTERN = /runtime is missing|cannot find package|cannot find module|err_module_not_found|no transcribe\.cpp native library|cannot find the native koffi module|failed to load shared library|transcribe_library points at a missing file|partially installed|abierror|versionmismatch|not a valid win32 application/i;

function prependEnvPath(env, key, directory) {
  const existingKey = key.toLowerCase() === 'path'
    ? (Object.keys(env).find(candidate => candidate.toLowerCase() === 'path') || 'PATH')
    : key;
  env[existingKey] = [directory, env[existingKey]].filter(Boolean).join(path.delimiter);
}

class TranscribeProcess {
  constructor({ app, fork, log, platform = process.platform, arch = process.arch, resourcesPath = process.resourcesPath, resolveModule } = {}) {
    this.app = app;
    this.fork = fork;
    this.log = log;
    this.platform = platform;
    this.arch = arch;
    this.resourcesPath = resourcesPath;
    this.resolveModule = resolveModule || createRequire(__filename).resolve;
  }

  hasModel(id) {
    return this.worker?.id === id && this.worker.ready;
  }

  runtimeMissingMessage() {
    return this.app.isPackaged
      ? 'The local speech runtime is missing. Reinstall EterX to restore it.'
      : 'The local speech runtime is missing. Run npm install (and npm run desktop:prepare-whisper on Windows ARM64) to install it.';
  }

  resolveRuntimePaths() {
    const platform = this.platform;
    const arch = this.arch;
    const provider = transcribeProvider(platform, arch);
    const library = transcribeLibraryName(platform);
    const resources = this.app.isPackaged ? path.join(this.resourcesPath, 'runtime') : null;
    if (resources) {
      const bindingPath = path.join(resources, 'dependencies.asar', 'node_modules', 'transcribe-cpp', 'dist', 'index.js');
      let libraryPath = null;
      if (provider) {
        libraryPath = path.join(resources, 'dependencies.asar.unpacked', 'node_modules', ...provider.split('/'), library);
      } else if (platform === 'win32' && arch === 'arm64') {
        const candidates = [
          path.join(this.resourcesPath, 'app.asar.unpacked', 'runtime', 'assets', 'native', 'transcribe', 'win32-arm64', library),
          path.join(resources, 'assets', 'native', 'transcribe', 'win32-arm64', library),
        ];
        libraryPath = candidates.find(candidate => fs.existsSync(candidate)) || candidates[0];
      }
      return {
        bindingPath,
        bindingExists: fs.existsSync(bindingPath),
        libraryPath,
        libraryExists: Boolean(libraryPath && fs.existsSync(libraryPath)),
        provider,
      };
    }

    let bindingPkg = null;
    try {
      bindingPkg = this.resolveModule('transcribe-cpp/package.json');
    } catch { }
    let libraryPath = null;
    if (provider) {
      try {
        libraryPath = path.join(path.dirname(this.resolveModule(`${provider}/package.json`)), library);
      } catch {
        const tuple = provider.replace('@transcribe-cpp/', '');
        const prebuild = bindingPkg ? path.join(path.dirname(bindingPkg), 'prebuilds', tuple, 'lib', library) : null;
        if (prebuild && fs.existsSync(prebuild)) libraryPath = prebuild;
      }
    } else if (platform === 'win32' && arch === 'arm64') {
      libraryPath = path.join(this.app.getAppPath(), 'desktop-runtime', 'assets', 'native', 'transcribe', 'win32-arm64', library);
    }
    if (!libraryPath && process.env.TRANSCRIBE_LIBRARY) {
      libraryPath = process.env.TRANSCRIBE_LIBRARY;
    }
    return {
      bindingPath: null,
      bindingExists: Boolean(bindingPkg),
      libraryPath,
      libraryExists: Boolean(libraryPath && fs.existsSync(libraryPath)),
      provider,
    };
  }

  assertRuntimeAvailable() {
    const resolved = this.resolveRuntimePaths();
    if (!resolved.provider && !(this.platform === 'win32' && this.arch === 'arm64') && !resolved.libraryExists) {
      throw new Error(`The local speech runtime for ${this.platform}/${this.arch} is unavailable.`);
    }
    if (!resolved.bindingExists || !resolved.libraryExists) {
      throw new Error(this.runtimeMissingMessage());
    }
    return resolved;
  }

  launch(cpuOnly) {
    const resolved = this.assertRuntimeAvailable();
    const env = { ...process.env };
    delete env.TRANSCRIBE_LIBRARY;
    delete env.TRANSCRIBE_BACKENDS;
    if (cpuOnly) env.TRANSCRIBE_BACKENDS = 'cpu';
    if (resolved.libraryPath) {
      env.TRANSCRIBE_LIBRARY = resolved.libraryPath;
      const libraryDir = path.dirname(resolved.libraryPath);
      if (this.platform === 'linux') prependEnvPath(env, 'LD_LIBRARY_PATH', libraryDir);
      else if (this.platform === 'darwin') prependEnvPath(env, 'DYLD_LIBRARY_PATH', libraryDir);
      else if (this.platform === 'win32') prependEnvPath(env, 'PATH', libraryDir);
    }

    const child = this.fork(path.join(__dirname, 'transcribe-worker.js'), [], {
      env,
      stdio: 'pipe',
      serviceName: 'EterX Speech',
      allowLoadingUnsignedLibraries: true,
    });
    const worker = { child, bindingPath: resolved.bindingPath, requests: new Map(), counter: 0, ready: false };
    this.worker = worker;
    child.stderr?.on('data', chunk => this.log(`[transcribe.cpp] ${String(chunk).trim().slice(0, 1200)}`));
    child.stdout?.resume();
    child.on('message', message => {
      const finish = worker.requests.get(message?.id);
      if (finish) finish(message.error ? new Error(message.error) : null, message.text);
    });
    child.once('exit', code => {
      if (this.worker === worker) this.worker = null;
      const error = new Error(`The local speech process exited (${code}).`);
      for (const finish of worker.requests.values()) finish(error);
    });
    return worker;
  }

  request(worker, message, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const id = ++worker.counter;
      const finish = (error, text) => {
        worker.requests.delete(id);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(text);
      };
      const abort = () => {
        try { worker.child.postMessage({ type: 'cancel', id }); } catch {}
        finish(signal.reason);
      };
      worker.requests.set(id, finish);
      signal.addEventListener('abort', abort, { once: true });
      try { worker.child.postMessage({ ...message, id }); }
      catch (error) { finish(error); }
    });
  }

  async load(id, file, signal, onRetry) {
    if (this.hasModel(id)) return;
    this.assertRuntimeAvailable();
    this.stop();
    // Driver failures stay in the worker. Retry with CPU backends only.
    for (const cpuOnly of [false, true]) {
      signal.throwIfAborted();
      try {
        const worker = this.launch(cpuOnly);
        await this.request(worker, { type: 'load', file, cpuOnly, bindingPath: worker.bindingPath }, AbortSignal.any([signal, AbortSignal.timeout(LOAD_TIMEOUT_MS)]));
        signal.throwIfAborted();
        worker.id = id;
        worker.ready = true;
        return;
      } catch (error) {
        this.stop();
        signal.throwIfAborted();
        const missingRuntime = RUNTIME_MISSING_ERROR_PATTERN.test(String(error?.message || error));
        this.log(`[transcribe.cpp] Model load failed: ${error?.message || error}`);
        if (missingRuntime) {
          throw new Error(this.runtimeMissingMessage(), { cause: error });
        }
        if (cpuOnly) {
          throw new Error('Could not load the local speech model. Try a smaller model in Settings → Voice.', { cause: error });
        }
        onRetry?.();
      }
    }
  }

  decode(id, samples, language, signal) {
    if (!this.hasModel(id)) throw new Error('The local speech model is unavailable.');
    return this.request(this.worker, { type: 'decode', samples, language }, signal);
  }

  stop() {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    for (const finish of worker.requests.values()) finish(new Error('The local speech process was stopped.'));
    try { worker.child.kill(); } catch { }
  }
}

module.exports = { TranscribeProcess };
