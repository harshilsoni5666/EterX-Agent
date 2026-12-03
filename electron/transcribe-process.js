'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { transcribeProvider, transcribeLibraryName } = require('./transcribe-config');

const LOAD_TIMEOUT_MS = 180_000;

class TranscribeProcess {
  constructor({ app, fork, log }) {
    this.app = app;
    this.fork = fork;
    this.log = log;
  }

  hasModel(id) {
    return this.worker?.id === id && this.worker.ready;
  }

  launch(cpuOnly) {
    const platform = process.platform;
    const arch = process.arch;
    const provider = transcribeProvider(platform, arch);
    const library = transcribeLibraryName(platform);
    const resources = this.app.isPackaged ? path.join(process.resourcesPath, 'runtime') : null;
    const env = { ...process.env };
    delete env.TRANSCRIBE_LIBRARY;
    delete env.TRANSCRIBE_BACKENDS;
    if (cpuOnly) env.TRANSCRIBE_BACKENDS = 'cpu';
    if (resources && provider) {
      env.TRANSCRIBE_LIBRARY = path.join(resources, 'dependencies.asar.unpacked', 'node_modules', provider, library);
    } else if (platform === 'win32' && arch === 'arm64') {
      const root = resources ? path.join(process.resourcesPath, 'app.asar.unpacked', 'runtime') : path.join(this.app.getAppPath(), 'desktop-runtime');
      env.TRANSCRIBE_LIBRARY = path.join(root, 'assets', 'native', 'transcribe', 'win32-arm64', library);
    }
    if (env.TRANSCRIBE_LIBRARY && !fs.existsSync(env.TRANSCRIBE_LIBRARY)) {
      throw new Error('The local speech runtime is missing. Reinstall EterX to restore it.');
    }

    const bindingPath = resources ? path.join(resources, 'dependencies.asar', 'node_modules', 'transcribe-cpp', 'dist', 'index.js') : null;
    const child = this.fork(path.join(__dirname, 'transcribe-worker.js'), [], {
      env,
      stdio: 'pipe',
      serviceName: 'EterX Speech',
      allowLoadingUnsignedLibraries: true,
    });
    const worker = { child, bindingPath, requests: new Map(), counter: 0, ready: false };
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

  async load(id, file, signal) {
    if (this.hasModel(id)) return;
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
        this.log(`[transcribe.cpp] Model load failed: ${error.message || error}`);
        if (cpuOnly) {
          const message = /runtime is missing|cannot find package|no transcribe.cpp native library/i.test(error.message)
            ? 'The local speech runtime is missing. Reinstall EterX to restore it.'
            : 'Could not load the local speech model. Try a smaller model in Settings → General.';
          throw new Error(message, { cause: error });
        }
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
    worker.child.kill();
  }
}

module.exports = { TranscribeProcess };
