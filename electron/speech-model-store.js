'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { setTimeout: delay } = require('timers/promises');
const { MODELS, LANGUAGES, DEFAULT_MODELS, MULTILINGUAL_DEFAULT_MODEL, getModel } = require('./speech-model-config');

class SpeechModelStore {
  constructor({ app, onState }) {
    this.app = app;
    this.onState = onState;
    this.tasks = new Map();
    this.states = new Map();
    this.verified = new Map();
    this.closed = false;
  }

  model(id) {
    if (typeof id !== 'string' || !Object.hasOwn(MODELS, id)) throw new Error('Unknown speech model. Refresh the model list and try again.');
    return getModel(id);
  }

  destination(model) {
    return path.join(this.app.getPath('userData'), 'models', model.engine, model.file);
  }

  bundledPaths(model) {
    if (model.engine !== 'whisper.cpp') return [];
    const relative = path.join('runtime', 'assets', 'native', 'whisper', 'models', model.file);
    return this.app.isPackaged ? [
      // NSIS writes the large model directly to its destination. A distinct
      // extension keeps Electron's own .bin snapshots in the main archive.
      path.join(process.resourcesPath, 'runtime', 'assets', 'native', 'whisper', path.parse(model.file).name + '.ggml'),
      path.join(process.resourcesPath, relative),
      path.join(process.resourcesPath, 'app.asar.unpacked', relative),
      path.join(this.app.getAppPath(), relative),
    ] : [path.join(this.app.getAppPath(), 'desktop-runtime', 'assets', 'native', 'whisper', 'models', model.file)];
  }

  present(file, model) {
    try { return fs.statSync(file).size === model.bytes; } catch { return false; }
  }

  state(model) {
    const known = this.states.get(model.id);
    if (this.tasks.has(model.id) || known?.status === 'error' || known?.status === 'cancelled') return known || { status: 'preparing', progress: 0 };
    const bundled = this.bundledPaths(model).some(file => this.present(file, model));
    const installed = bundled || this.present(this.destination(model), model);
    return { status: installed ? 'installed' : 'available', progress: installed ? 100 : 0, bundled };
  }

  catalog() {
    return {
      defaultModel: DEFAULT_MODELS.auto,
      defaultModels: DEFAULT_MODELS,
      multilingualDefaultModel: MULTILINGUAL_DEFAULT_MODEL,
      languages: Object.entries(LANGUAGES).map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
      models: Object.values(MODELS).map(model => {
        const { id, name, bytes, precision, languageCodes, detectsLanguage, engine } = model;
        return {
          id, name, bytes, precision, engine,
          languages: languageCodes ? Object.keys(languageCodes) : undefined,
          englishWithAutoDetect: Boolean(languageCodes && Object.keys(languageCodes).length > 1 && !detectsLanguage),
          ...this.state(model),
        };
      }),
    };
  }

  publish(id, state) {
    const next = { ...state, id };
    this.states.set(id, next);
    this.onState?.(next);
  }

  async verify(file, model, signal) {
    if (!this.present(file, model)) return false;
    const stat = fs.statSync(file);
    const fingerprint = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${model.sha256}`;
    if (this.verified.get(file) === fingerprint) return true;
    const hash = crypto.createHash('sha256');
    // Large local models otherwise need tens of thousands of read callbacks.
    await pipeline(fs.createReadStream(file, { highWaterMark: 1024 * 1024 }), hash, { signal });
    const valid = hash.digest('hex') === model.sha256;
    if (valid) this.verified.set(file, fingerprint);
    return valid;
  }

  ensure(id, { background = false } = {}) {
    if (this.closed) return Promise.reject(new Error('Local speech recognition is shutting down.'));
    const model = this.model(id);
    const existing = this.tasks.get(id);
    if (existing) {
      if (background) existing.background = true;
      // A cancelled task must finish deleting its temporary file before a
      // rapid Retry can open a new file with the same name.
      if (existing.controller.signal.aborted) return existing.promise.catch(() => {}).then(() => this.ensure(id, { background }));
      return existing.promise;
    }
    const task = { controller: new AbortController(), background, promise: null, reason: '' };
    this.tasks.set(id, task);
    this.publish(id, { status: 'preparing', progress: 0 });
    task.promise = this.prepare(model, task).then(file => {
      this.publish(id, { status: 'installed', progress: 100, bundled: this.bundledPaths(model).includes(file) });
      return file;
    }).catch(error => {
      const cancelled = task.reason === 'cancelled' || this.closed;
      const message = cancelled ? 'Download cancelled.'
        : error?.code === 'ENOSPC' ? 'Not enough free disk space. Free some space and retry.'
        : error?.code === 'EACCES' || error?.code === 'EPERM' ? 'EterX cannot write to its model folder. Allow access and retry.'
        : task.reason === 'stalled' ? 'Download stalled. Check your connection and retry.'
        : /fetch failed|network|ENOTFOUND|ECONNRESET/i.test(String(error?.message || error)) ? 'Download failed. Check your connection and retry.'
        : String(error?.message || 'Could not prepare this speech model.');
      this.publish(id, { status: cancelled ? 'cancelled' : 'error', progress: 0, error: message });
      throw new Error(message);
    }).finally(() => { if (this.tasks.get(id) === task) this.tasks.delete(id); });
    return task.promise;
  }

  async prepare(model, task) {
    const signal = task.controller.signal;
    const destination = this.destination(model);
    for (const file of [destination, ...this.bundledPaths(model)]) {
      if (!(await this.verify(file, model, signal))) continue;
      signal.throwIfAborted();
      if (!/\.asar[\\/]/i.test(file)) return file;
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const temporary = `${destination}.copy`;
      try {
        await pipeline(fs.createReadStream(file), fs.createWriteStream(temporary), { signal });
        signal.throwIfAborted();
        fs.rmSync(destination, { force: true });
        fs.renameSync(temporary, destination);
        return destination;
      } finally { fs.rmSync(temporary, { force: true }); }
    }

    signal.throwIfAborted();
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const temporary = `${destination}.download`;
    try {
      await this.download(model, temporary, task);
      this.publish(model.id, { status: 'verifying', progress: 99 });
      if (!(await this.verify(temporary, model, signal))) throw new Error('The downloaded model is incomplete or damaged. Please retry.');
      signal.throwIfAborted();
      fs.renameSync(temporary, destination);
      // A rename can change ctime, so record the verified fingerprint at its final path.
      const stat = fs.statSync(destination);
      this.verified.set(destination, `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${model.sha256}`);
      return destination;
    } finally {
      this.verified.delete(temporary);
      fs.rmSync(temporary, { force: true });
    }
  }

  async download(model, temporary, task) {
    const signal = task.controller.signal;
    // A crashed app can leave an unverified file. Resume only the bytes written by this task.
    fs.rmSync(temporary, { force: true });
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const received = fs.statSync(temporary, { throwIfNoEntry: false })?.size || 0;
      if (received === model.bytes) return;
      try {
        await this.downloadRange(model, temporary, received, signal);
        return;
      } catch (error) {
        const retryable = error.retryable || error.name === 'TimeoutError' || error instanceof TypeError
          || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code);
        if (signal.aborted || !retryable || attempt >= 2) {
          if (!signal.aborted && error.name === 'TimeoutError') task.reason = 'stalled';
          throw error;
        }
        await delay(500 * (attempt + 1), undefined, { signal });
      }
    }
  }

  async downloadRange(model, temporary, start, taskSignal) {
    let idleTimer;
    const idle = new AbortController();
    const signal = AbortSignal.any([taskSignal, idle.signal]);
    const heartbeat = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idle.abort(new DOMException('Speech model download stalled.', 'TimeoutError'));
      }, 90000);
      idleTimer.unref?.();
    };
    try {
      heartbeat();
      const response = await fetch(model.url, {
        redirect: 'follow', signal, headers: start ? { Range: `bytes=${start}-` } : undefined,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        const error = new Error(`Speech model download failed (${response.status}). Retry when the connection is available.`);
        error.retryable = [408, 425, 429, 500, 502, 503, 504].includes(response.status);
        throw error;
      }
      const resumed = response.status === 206 && start > 0;
      if (response.status === 206 && response.headers.get('content-range') !== `bytes ${start}-${model.bytes - 1}/${model.bytes}`) {
        await response.body.cancel();
        throw new Error('The model server returned an unexpected download range. Please retry.');
      }
      let received = resumed ? start : 0;
      let lastPercent = -1;
      this.publish(model.id, { status: 'downloading', progress: Math.floor(received / model.bytes * 100), received });
      const meter = new Transform({ transform: (chunk, _encoding, callback) => {
        heartbeat();
        received += chunk.length;
        if (received > model.bytes) return callback(new Error('The model download has an unexpected size. Please retry.'));
        const progress = Math.min(99, Math.floor(received / model.bytes * 100));
        if (progress !== lastPercent) {
          lastPercent = progress;
          this.publish(model.id, { status: 'downloading', progress, received });
        }
        callback(null, chunk);
      } });
      await pipeline(response.body, meter, fs.createWriteStream(temporary, { flags: resumed ? 'a' : 'w' }), { signal });
      if (received !== model.bytes) {
        const error = new Error('The model download ended early. Please retry.');
        error.retryable = true;
        throw error;
      }
    } catch (error) {
      if (idle.signal.aborted) throw idle.signal.reason;
      throw error;
    } finally {
      clearTimeout(idleTimer);
    }
  }

  cancel(id, { preserveBackground = false } = {}) {
    this.model(id);
    const task = this.tasks.get(id);
    if (!task || (preserveBackground && task.background)) return false;
    task.reason = 'cancelled';
    task.controller.abort();
    return true;
  }

  shutdown() {
    this.closed = true;
    for (const task of this.tasks.values()) task.controller.abort();
  }
}

module.exports = { SpeechModelStore };
