'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { RUNTIME_REVISION } = require('./whisper-config');
const { getModel, getModelLanguage, normalizeLanguage } = require('./speech-model-config');
const { SpeechModelStore } = require('./speech-model-store');
const { TranscribeProcess } = require('./transcribe-process');

const SAMPLE_RATE = 16000;
const FIRST_PREVIEW_SAMPLES = Math.round(SAMPLE_RATE * 1.2);
const LARGE_FIRST_PREVIEW_SAMPLES = SAMPLE_RATE * 2;
const PREVIEW_INTERVAL_SAMPLES = Math.round(SAMPLE_RATE * 2.4);
const LARGE_PREVIEW_INTERVAL_SAMPLES = SAMPLE_RATE * 4;
const MAX_WINDOW_SAMPLES = SAMPLE_RATE * 14;
const MAX_BUFFERED_SAMPLES = SAMPLE_RATE * 120;
const PAUSE_SAMPLES = Math.round(SAMPLE_RATE * 0.55);
const TAIL_SAMPLES = Math.round(SAMPLE_RATE * 0.25);
const SPEECH_FRAME_SAMPLES = Math.round(SAMPLE_RATE * 0.03);
const LEAD_IN_SAMPLES = Math.round(SAMPLE_RATE * 0.15);
const MIN_AUDIO_CONTEXT = 256;
const AUDIO_CONTEXT_BLOCK = 32;
const MIN_RMS = 0.006;
const FINISH_TIMEOUT_MS = 300000;

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function wavHeader(pcm) {
  const wav = Buffer.allocUnsafe(44);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  return wav;
}

function multipartInferenceBody(samples, language, prompt) {
  const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  // Whisper's encoder has one position per 20 ms. Leave a block of padding
  // on short clips without running its full 30-second encoder window.
  const positions = samples.length / (SAMPLE_RATE / 50);
  const audioContext = Math.max(MIN_AUDIO_CONTEXT, (Math.ceil(positions / AUDIO_CONTEXT_BLOCK) + 1) * AUDIO_CONTEXT_BLOCK);
  const boundary = `----eterx-whisper-${crypto.randomBytes(12).toString('hex')}`;
  const fields = [
    ['response_format', 'json'],
    ['audio_ctx', String(audioContext)],
    ['temperature', '0.0'],
    ['temperature_inc', '0.2'],
    ['language', language],
    ['prompt', String(prompt || '').slice(-1200)],
    ['carry_initial_prompt', 'true'],
  ];
  const chunks = [];
  for (const [name, value] of fields) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dictation.wav"\r\nContent-Type: audio/wav\r\n\r\n`));
  chunks.push(wavHeader(pcm), pcm);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(chunks) };
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function serverReady(port, requestPath) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${requestPath}/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok && (await response.json()).status === 'ok';
  } catch {
    return false;
  }
}

function hasSpeechEnergy(samples, start, end) {
  let energy = 0;
  for (let index = start; index < end; index++) {
    const value = samples[index];
    energy += value * value;
  }
  return energy >= (end - start) * (MIN_RMS * 32768) ** 2;
}

function lastAudibleSample(samples) {
  for (let end = samples.length; end > 0; end -= SPEECH_FRAME_SAMPLES) {
    if (hasSpeechEnergy(samples, Math.max(0, end - SPEECH_FRAME_SAMPLES), end)) return end;
  }
  return 0;
}

function firstSpeechSample(samples) {
  // Measure short frames so a brief word is not diluted by a long pause.
  let previousFrameWasVoiced = false;
  for (let start = 0; start < samples.length; start += SPEECH_FRAME_SAMPLES) {
    const end = Math.min(samples.length, start + SPEECH_FRAME_SAMPLES);
    const voiced = hasSpeechEnergy(samples, start, end);
    if (voiced && previousFrameWasVoiced) return start - SPEECH_FRAME_SAMPLES;
    previousFrameWasVoiced = voiced;
  }
  return -1;
}

function findWindowEnd(samples) {
  // At the window limit, prefer a short pause in the last three seconds.
  let quietFrames = 0;
  const earliest = samples.length - SAMPLE_RATE * 3;
  for (let end = samples.length; end > earliest; end -= SPEECH_FRAME_SAMPLES) {
    if (hasSpeechEnergy(samples, end - SPEECH_FRAME_SAMPLES, end)) {
      quietFrames = 0;
    } else if (++quietFrames === 6) {
      return end + SPEECH_FRAME_SAMPLES * 2;
    }
  }
  return samples.length;
}

class SpeechDictation {
  constructor({ app, spawn, fork, log, send, onModelState }) {
    this.app = app;
    this.spawn = spawn;
    this.log = log;
    this.send = send;
    this.server = null;
    this.serverPort = 0;
    this.serverRequestPath = '';
    this.serverHasAudioContext = false;
    this.serverStarting = null;
    this.session = null;
    this.drainingSessions = new Map();
    this.transcribe = new TranscribeProcess({ app, fork, log });
    this.models = new SpeechModelStore({ app, onState: state => {
      onModelState?.(state);
      if (this.pendingStart?.modelId !== state.id) return;
      if (state.status === 'downloading') this.loading(`Downloading ${getModel(state.id).name}… ${state.progress}%`, state.progress);
      else if (state.status === 'preparing' || state.status === 'verifying') this.loading(`Preparing ${getModel(state.id).name}…`);
    } });
    this.serverModel = null;
    this.pendingStart = null;
    this.closed = false;
  }

  runtimeDirectory() {
    const relative = path.join('runtime', 'assets', 'native', 'whisper', `${process.platform}-${process.arch}`);
    const candidates = this.app.isPackaged
      ? [
          path.join(process.resourcesPath, relative),
          path.join(process.resourcesPath, 'app.asar.unpacked', relative),
        ]
      : [path.join(this.app.getAppPath(), 'desktop-runtime', 'assets', 'native', 'whisper', `${process.platform}-${process.arch}`)];
    const executable = process.platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
    const available = candidates.find(candidate => fs.existsSync(path.join(candidate, executable)));
    if (available) return available;
    if (!this.app.isPackaged) return null;

    // Older installers stored the executable and its DLLs inside app.asar.
    // Electron's fs can read those files, but the OS cannot spawn them there
    // (nor use an archive directory as cwd). Materialize the entire runtime.
    const archived = path.join(this.app.getAppPath(), relative);
    if (!fs.existsSync(path.join(archived, executable))) return null;
    const destination = path.join(this.app.getPath('userData'), 'speech-runtime', `${this.app.getVersion()}-${RUNTIME_REVISION}`, `${process.platform}-${process.arch}`);
    const marker = path.join(destination, '.complete');
    if (!fs.existsSync(marker) || !fs.existsSync(path.join(destination, executable))) {
      const copyDirectory = (source, target) => {
        fs.mkdirSync(target, { recursive: true });
        for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
          const output = path.join(target, entry.name);
          if (entry.isDirectory()) copyDirectory(path.join(source, entry.name), output);
          else fs.copyFileSync(path.join(source, entry.name), output);
        }
      };
      copyDirectory(archived, destination);
      if (process.platform !== 'win32') fs.chmodSync(path.join(destination, executable), 0o755);
      fs.writeFileSync(marker, RUNTIME_REVISION);
    }
    return destination;
  }

  loading(text, progress) {
    const pending = this.pendingStart;
    if (pending) this.send(pending.owner, { type: 'loading', text, progress, sessionId: pending.sessionId });
  }

  ensureModel(model) {
    return this.models.ensure(model.id);
  }

  async terminateServer() {
    const child = this.server;
    this.server = null;
    this.serverPort = 0;
    this.serverRequestPath = '';
    this.serverModel = null;
    this.serverHasAudioContext = false;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      const finish = () => { clearTimeout(timer); child.removeListener('exit', finish); resolve(); };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish();
      }, 2000);
      child.once('exit', finish);
      try { child.kill(); } catch { finish(); }
    });
  }

  async launchServer(runtime, modelPath, model, cpuOnly, request) {
    const executable = path.join(runtime, process.platform === 'win32' ? 'whisper-server.exe' : 'whisper-server');
    if (/\.asar[\\/]/i.test(executable)) throw new Error('The speech engine must be installed outside the application archive. Reinstall EterX.');
    if (process.platform !== 'win32') fs.accessSync(executable, fs.constants.X_OK);
    const port = await findAvailablePort();
    if (this.closed) throw new Error('Local speech recognition is shutting down.');
    if (this.pendingStart !== request) return;
    const requestPath = `/eterx-${crypto.randomBytes(18).toString('hex')}`;
    const cores = os.availableParallelism?.() || os.cpus().length || 1;
    const threadCount = Math.max(1, Math.min(8, Math.floor(cores * 0.75)));
    const environment = { ...process.env };
    if (process.platform === 'linux') environment.LD_LIBRARY_PATH = [runtime, environment.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter);
    if (process.platform === 'darwin') environment.DYLD_LIBRARY_PATH = [runtime, environment.DYLD_LIBRARY_PATH].filter(Boolean).join(path.delimiter);
    // DLLs and dynamically selected CPU backends live beside the executable.
    const pathKey = Object.keys(environment).find(key => key.toLowerCase() === 'path') || 'PATH';
    environment[pathKey] = [runtime, environment[pathKey]].filter(Boolean).join(path.delimiter);
    const child = this.spawn(executable, [
      '--model', modelPath,
      '--host', '127.0.0.1',
      '--port', String(port),
      '--request-path', requestPath,
      '--threads', String(threadCount),
      '--language', 'auto',
      '--no-timestamps',
      '--suppress-nst',
      ...(cpuOnly ? ['--no-gpu'] : []),
    ], { cwd: runtime, env: environment, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.server = child;
    let startupError;
    let diagnostics = '';
    child.once('error', error => { startupError = error; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      diagnostics = (diagnostics + String(chunk || '')).slice(-4000);
      // logToFile is synchronous. Keep routine decoder output off the UI thread.
      if (/\b(error|failed|fatal)\b/i.test(String(chunk))) this.log(`[whisper.cpp] ${String(chunk).trim().slice(0, 800)}`);
    });
    child.once('exit', (code, signal) => {
      if (this.server !== child) return;
      this.server = null;
      this.serverPort = 0;
      this.serverRequestPath = '';
      this.serverModel = null;
      this.serverHasAudioContext = false;
      this.log(`[whisper.cpp] Server exited: ${code ?? signal ?? 'unknown'}`);
      for (const active of [this.session, ...this.drainingSessions.values()]) {
        if (!active) continue;
        this.emit(active, { type: 'error', code: 'whisper-exit', text: 'Local speech recognition stopped. Your existing text is kept. Try the microphone again, or choose the lightweight speech model in Settings → Voice.' });
        active.cancelled = true;
        active.inference?.controller.abort();
      }
      this.session = null;
    });
    const startedAt = Date.now();
    try {
      while (this.pendingStart === request) {
        if (startupError) throw startupError;
        if (this.closed || child.exitCode !== null || child.signalCode !== null) throw new Error('The local speech engine could not load.');
        if (Date.now() - startedAt > 180000) throw new Error('The local speech engine took too long to load.');
        if (await serverReady(port, requestPath)) {
          if (this.pendingStart !== request) break;
          if (this.closed || this.server !== child || child.exitCode !== null || child.signalCode !== null) throw new Error('The local speech engine stopped while loading.');
          this.serverPort = port;
          this.serverRequestPath = requestPath;
          this.serverModel = model.id;
          return;
        }
        await delay(Date.now() - startedAt < 2500 ? 80 : 250);
      }
      if (this.server === child) await this.terminateServer();
    } catch (error) {
      if (this.server === child) await this.terminateServer();
      this.log(`[whisper.cpp] Startup failed: ${error?.message || error}\n${diagnostics}`);
      if (error?.code === 'ENOENT') throw new Error('The speech executable or a required library is missing. Reinstall EterX to restore its local speech runtime.');
      if (error?.code === 'EACCES' || error?.code === 'EPERM') throw new Error('The operating system blocked the speech engine. Allow EterX to run and try again.');
      if (/out of memory|alloc.*fail|bad_alloc/i.test(diagnostics)) throw new Error('There is not enough memory for this speech model. Choose Whisper Small in Settings → Voice.');
      throw error;
    }
  }

  async ensureEngine(model, request) {
    if (this.closed) throw new Error('Local speech recognition is shutting down.');
    if (this.pendingStart !== request) return;
    if (this.serverStarting) {
      await this.serverStarting.catch(() => {});
      return this.ensureEngine(model, request);
    }
    if (model.engine === 'transcribe.cpp' && this.transcribe.hasModel(model.id)) return;
    if (this.server && this.server.exitCode === null && this.server.signalCode === null && this.serverPort && this.serverModel === model.id) return;
    const runtime = model.engine === 'whisper.cpp' ? this.runtimeDirectory() : null;
    if (model.engine === 'whisper.cpp' && !runtime) {
      throw new Error(`The local speech runtime for ${process.platform}/${process.arch} is missing. Reinstall EterX to restore it.`);
    }
    if (model.engine === 'transcribe.cpp') {
      this.transcribe.assertRuntimeAvailable();
    }
    // An explicit Settings download can outlive a cancelled microphone start.
    // Wait for it before taking the lock used to switch native engines.
    this.loading(`Preparing ${model.name}…`);
    const modelPath = await this.ensureModel(model);
    if (this.closed) throw new Error('Local speech recognition is shutting down.');
    if (this.pendingStart !== request) return;

    // The model is on disk. Capture the first words while the native engine
    // loads, without ever recording through a first-time download.
    request.acceptAudio = true;
    this.emit(request, { type: 'capture-ready' });
    this.serverStarting = (async () => {
      await this.terminateServer();
      this.transcribe.stop();
      if (this.closed) throw new Error('Local speech recognition is shutting down.');
      if (this.pendingStart !== request) return;
      this.loading(`Loading ${model.name}…`);
      if (model.engine === 'transcribe.cpp') {
        await this.transcribe.load(
          model.id,
          modelPath,
          request.controller.signal,
          () => this.loading('Retrying local speech recognition on the CPU…'),
        );
        return;
      }
      try {
        await this.launchServer(runtime, modelPath, model, process.platform !== 'darwin', request);
      } catch (error) {
        if (process.platform !== 'darwin' || this.closed || this.pendingStart !== request) throw error;
        this.loading('Retrying local speech recognition on the CPU…');
        await this.launchServer(runtime, modelPath, model, true, request);
      }
    })().finally(() => {
      this.serverStarting = null;
    });
    return this.serverStarting;
  }

  async start(owner, language, sessionId = crypto.randomUUID(), modelId) {
    if (this.closed) throw new Error('Local speech recognition is shutting down.');
    const selectedLanguage = normalizeLanguage(language);
    const model = getModel(modelId, selectedLanguage);
    const modelLanguage = getModelLanguage(model, selectedLanguage);
    if (!modelLanguage) {
      throw new Error(`${model.name} does not support the selected language. Change the model or dictation language in Settings → Voice.`);
    }
    // Every renderer using the shared engine must release its microphone,
    // including a chat that is still preparing or draining its last words.
    if (this.pendingStart) this.emit(this.pendingStart, { type: 'stopped' });
    for (const previous of [this.session, ...this.drainingSessions.values()]) {
      if (previous) this.emit(previous, { type: 'stopped' });
    }
    const previousStop = this.stop(null, false, null, true);
    const largeModel = model.engine === 'whisper.cpp' ? /^(large|medium)/.test(model.family) : model.bytes >= 1_000_000_000;
    const previewInterval = largeModel ? LARGE_PREVIEW_INTERVAL_SAMPLES : PREVIEW_INTERVAL_SAMPLES;
    const request = {
      owner, ownerId: owner.id, sessionId, revision: 0, controller: new AbortController(),
      modelId: model.id, engine: model.engine, language: modelLanguage, acceptAudio: false,
      chunks: [], sampleCount: 0, lastVoiceEnd: 0, inference: null,
      firstPreview: largeModel ? LARGE_FIRST_PREVIEW_SAMPLES : FIRST_PREVIEW_SAMPLES,
      previewInterval, inferenceInterval: previewInterval,
      committedText: '', transcript: '', cachedWindow: null, stopping: false, cancelled: false,
    };
    this.pendingStart = request;
    await previousStop;
    if (this.pendingStart !== request || owner.isDestroyed()) return { started: false, cancelled: true };
    try {
      await this.ensureEngine(model, request);
    } catch (error) {
      if (this.pendingStart !== request || owner.isDestroyed()) return { started: false, cancelled: true };
      this.pendingStart = null;
      throw error;
    }
    if (this.pendingStart !== request || owner.isDestroyed()) return { started: false, cancelled: true };
    this.pendingStart = null;
    request.acceptAudio = true;
    this.session = request;
    this.emit(request, { type: 'ready' });
    this.scheduleInference(request);
    return { started: true, sessionId, supported: true, engine: model.engine, model: model.id, local: true };
  }

  emit(active, payload) {
    if (!active.cancelled) this.send(active.owner, {
      ...payload, sessionId: active.sessionId, revision: active.revision, engine: active.engine,
    });
  }

  reset(owner, sessionId, revision) {
    if (!Number.isSafeInteger(revision) || revision < 0) return;
    const active = this.pendingStart?.sessionId === sessionId ? this.pendingStart
      : this.session?.sessionId === sessionId ? this.session : this.drainingSessions.get(sessionId);
    if (!active || active.ownerId !== owner.id || active.sessionId !== sessionId || revision <= active.revision) return;
    active.revision = revision;
    active.chunks = [];
    active.sampleCount = 0;
    active.lastVoiceEnd = 0;
    active.committedText = '';
    active.transcript = '';
    active.cachedWindow = null;
    active.inference?.controller.abort();
  }

  push(owner, payload, sessionId, revision) {
    const active = this.session || this.pendingStart;
    if (!active?.acceptAudio || active.cancelled || active.ownerId !== owner.id || active.stopping || active.sessionId !== sessionId || active.revision !== revision) return;
    if (!(payload instanceof ArrayBuffer) && !ArrayBuffer.isView(payload)) return;
    if (!payload.byteLength || payload.byteLength % 2 || payload.byteLength > SAMPLE_RATE * 2 * 5) return;
    if (active.sampleCount >= MAX_BUFFERED_SAMPLES + SAMPLE_RATE * 5) return;
    // Electron already cloned the worklet's PCM. Keep that allocation and
    // copy only views into a larger or unaligned backing buffer.
    const buffer = payload instanceof ArrayBuffer ? payload : payload.buffer;
    const offset = payload instanceof ArrayBuffer ? 0 : payload.byteOffset;
    const samples = buffer.byteLength === payload.byteLength
      ? new Int16Array(buffer)
      : new Int16Array(new Uint8Array(buffer, offset, payload.byteLength).slice().buffer);
    const audible = lastAudibleSample(samples);
    if (audible) active.lastVoiceEnd = active.sampleCount + audible;
    active.chunks.push(samples);
    active.sampleCount += samples.length;
    if (!active.lastVoiceEnd && active.sampleCount > SAMPLE_RATE / 2) {
      this.consumeSamples(active, active.sampleCount - LEAD_IN_SAMPLES);
      return;
    }
    // Leave room for the last packet while the renderer flushes the worklet.
    if (!active.limitReached && active.sampleCount >= MAX_BUFFERED_SAMPLES) {
      active.limitReached = true;
      this.emit(active, { type: 'capture-limit', text: 'Finishing buffered dictation…' });
    }
    this.scheduleInference(active);
  }

  scheduleInference(active) {
    if (active !== this.session || active.cancelled || active.stopping || !active.lastVoiceEnd) return;
    const paused = active.sampleCount - active.lastVoiceEnd >= PAUSE_SAMPLES;
    if (active.inference) {
      // Remember a completed phrase even if the user starts the next one
      // before this preview finishes on a slow CPU.
      if (paused && active.inference.sampleCount >= active.lastVoiceEnd) active.inference.commitWindow = true;
      return;
    }
    const covered = active.cachedWindow?.samples || 0;
    const due = active.sampleCount - covered >= (covered ? active.inferenceInterval : active.firstPreview);
    if (paused || active.sampleCount >= MAX_WINDOW_SAMPLES || (due && active.lastVoiceEnd > covered)) {
      void this.infer(active, false);
    } else if (active.engine === 'whisper.cpp' && active.language === 'auto' && !this.serverHasAudioContext
      && !active.primeStarted && active.lastVoiceEnd >= SAMPLE_RATE / 4) {
      // Overlap the one-time language detector setup with the first phrase.
      // No model work on permission requests or an idle microphone.
      active.primeStarted = true;
      void this.infer(active, false, true);
    }
  }

  flattenedSamples(active) {
    const output = new Int16Array(Math.min(active.sampleCount, MAX_WINDOW_SAMPLES));
    let offset = 0;
    for (const chunk of active.chunks) {
      const count = Math.min(chunk.length, output.length - offset);
      output.set(chunk.subarray(0, count), offset);
      offset += count;
      if (offset === output.length) break;
    }
    return output;
  }

  consumeSamples(active, count) {
    active.cachedWindow = null;
    active.lastVoiceEnd = Math.max(0, active.lastVoiceEnd - count);
    active.sampleCount -= count;
    let consumed = 0;
    while (count > 0 && consumed < active.chunks.length) {
      const chunk = active.chunks[consumed];
      if (chunk.length <= count) {
        count -= chunk.length;
        consumed++;
      } else {
        active.chunks[consumed] = chunk.subarray(count);
        count = 0;
      }
    }
    if (consumed) active.chunks.splice(0, consumed);
  }

  async decode(samples, language, prompt, signal) {
    const server = this.server;
    if (!server || !this.serverPort) throw new Error('The local speech engine is unavailable.');
    const multipart = multipartInferenceBody(samples, language, prompt);
    const response = await fetch(
      `http://127.0.0.1:${this.serverPort}${this.serverRequestPath}/inference`, {
        method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${multipart.boundary}` },
        body: multipart.body, signal,
      });
    if (!response.ok) throw new Error(`whisper.cpp inference failed (${response.status}).`);
    const result = await response.json();
    if (result?.error || typeof result?.text !== 'string') throw new Error('The local speech engine returned an invalid transcription.');
    if (this.server === server) this.serverHasAudioContext = true;
    return result.text.replace(/\s+/g, ' ').trim();
  }

  async infer(active, final, primeOnly = false) {
    if (active.cancelled || active.inference) return;
    const revision = active.revision;
    if (!active.sampleCount) return;
    const capped = active.sampleCount >= MAX_WINDOW_SAMPLES;
    const endsWithPause = active.sampleCount - active.lastVoiceEnd >= PAUSE_SAMPLES;
    const commitWindow = final || capped || endsWithPause;
    // A pause or the final flush often adds only silence to a live preview.
    // Reuse it before allocating another window or running the model again.
    if (active.cachedWindow?.revision === revision && active.cachedWindow.hasText && active.cachedWindow.samples >= active.lastVoiceEnd) {
      if (commitWindow) {
        active.committedText = active.transcript;
        this.consumeSamples(active, active.sampleCount);
        if (final) this.emit(active, { type: 'final', text: active.transcript });
      }
      return;
    }
    const window = this.flattenedSamples(active);
    const samples = capped ? window.subarray(0, findWindowEnd(window)) : window;
    const audioEnd = active.lastVoiceEnd ? Math.min(samples.length, active.lastVoiceEnd + TAIL_SAMPLES) : samples.length;
    const speechStart = firstSpeechSample(samples);
    if (samples.length < SAMPLE_RATE * 0.16 || speechStart === -1) {
      this.consumeSamples(active, commitWindow ? samples.length : Math.max(0, samples.length - LEAD_IN_SAMPLES));
      if (capped && !final) this.scheduleInference(active);
      return;
    }
    if (final) this.emit(active, { type: 'processing' });
    const inferenceStarted = Date.now();
    const controller = new AbortController();
    const { promise: done, resolve: complete } = Promise.withResolvers();
    const inference = { controller, done, commitWindow, sampleCount: samples.length, warming: false, superseded: false };
    active.inference = inference;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, active.previewInterval === LARGE_PREVIEW_INTERVAL_SAMPLES ? 300000 : 120000);
    try {
      if (active.engine === 'whisper.cpp' && active.language === 'auto' && !this.serverHasAudioContext) {
        // whisper.cpp detects language using its previous encoder context.
        // Prime a short context once so the first detection can use it.
        inference.warming = true;
        await this.decode(new Int16Array(SAMPLE_RATE / 4), 'en', '', controller.signal);
        inference.warming = false;
        if (inference.superseded) return;
      }
      if (primeOnly) return;
      controller.signal.throwIfAborted();
      // Keep a lead-in for word starts and give language detection speech
      // near the beginning even if the user paused before speaking.
      const audio = samples.subarray(Math.max(0, speechStart - LEAD_IN_SAMPLES), audioEnd);
      const text = await (active.engine === 'transcribe.cpp'
        ? this.transcribe.decode(active.modelId, audio, active.language, controller.signal)
        : this.decode(audio, active.language, active.committedText, controller.signal));
      if (active.cancelled || revision !== active.revision) return;
      controller.signal.throwIfAborted();
      // Every event is a full snapshot. A revised partial replaces the current
      // window; only non-overlapping audio windows are committed permanently.
      const previous = active.transcript;
      if (text || !active.cachedWindow) {
        const space = active.committedText && text && !/^[,.;:!?…。，、！？：；]/u.test(text)
          && !(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(active.committedText)
            && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text));
        active.transcript = active.committedText + (space ? ' ' : '') + text;
      }
      const coversSpeech = active.lastVoiceEnd <= samples.length;
      const paused = active.sampleCount - active.lastVoiceEnd >= PAUSE_SAMPLES;
      if (commitWindow || (text && (inference.commitWindow || (coversSpeech && (active.stopping || paused))))) {
        active.committedText = active.transcript;
        this.consumeSamples(active, coversSpeech ? active.sampleCount : samples.length);
      } else {
        active.cachedWindow = { revision, samples: samples.length, hasText: Boolean(text) };
      }
      if (final || active.transcript !== previous) {
        this.emit(active, { type: final ? 'final' : 'partial', text: active.transcript });
      }
    } catch (error) {
      if (!active.cancelled && revision === active.revision && (timedOut || !controller.signal.aborted)) {
        const message = timedOut
          ? 'Transcription took too long. Your existing text is kept. Try a smaller speech model in Settings → Voice.'
          : 'Local transcription failed. Your existing text is kept. Try the microphone again.';
        this.log(`[${active.engine}] Inference failed: ${error?.message || error}`);
        this.emit(active, { type: 'error', code: 'speech-inference', text: message });
        active.cancelled = true;
      }
    } finally {
      clearTimeout(timeout);
      active.inference = null;
      complete();
      // Slow CPUs should spend their time on new audio, rather than repeatedly
      // transcribing the same growing partial window on every audio interval.
      if (!primeOnly && !controller.signal.aborted && !inference.superseded) {
        const elapsedSamples = Math.ceil((Date.now() - inferenceStarted) / 1000 * SAMPLE_RATE);
        active.inferenceInterval = Math.max(active.previewInterval, Math.min(MAX_WINDOW_SAMPLES, elapsedSamples));
      }
      // Re-evaluate the current backlog once. A busy decoder never queues
      // a series of obsolete previews for the same utterance.
      this.scheduleInference(active);
    }
  }

  async stop(owner = null, emitStopped = true, sessionId = null, discard = false) {
    const pending = this.pendingStart;
    let stoppedPending = false;
    if (pending && (!owner || pending.ownerId === owner.id) && (!sessionId || pending.sessionId === sessionId)) {
      this.pendingStart = null;
      stoppedPending = true;
      pending.controller.abort();
      this.models.cancel(pending.modelId, { preserveBackground: true });
      if (emitStopped) this.emit(pending, { type: 'stopped' });
    }
    if (discard) {
      for (const draining of this.drainingSessions.values()) {
        if ((owner && draining.ownerId !== owner.id) || (sessionId && draining.sessionId !== sessionId)) continue;
        draining.cancelled = true;
        draining.inference?.controller.abort();
      }
    }
    const active = sessionId ? (this.session?.sessionId === sessionId ? this.session : this.drainingSessions.get(sessionId)) : this.session;
    if (!active || (owner && active.ownerId !== owner.id) || (sessionId && active.sessionId !== sessionId)) return stoppedPending;
    if (this.session === active) this.session = null;
    active.stopping = true;
    if (discard) {
      active.cancelled = true;
      active.inference?.controller.abort();
      return true;
    }
    if (active.stopPromise) return active.stopPromise;
    const decoding = active.inference;
    if (decoding && !decoding.commitWindow && active.lastVoiceEnd > decoding.sampleCount) {
      // The final decode needs the complete utterance. Keep a running warmup,
      // but cancel a preview that would only transcribe the same audio twice.
      decoding.superseded = true;
      if (!decoding.warming) decoding.controller.abort();
    }
    this.drainingSessions.set(active.sessionId, active);
    active.stopPromise = (async () => {
      const timeout = setTimeout(() => {
        if (active.cancelled) return;
        this.emit(active, { type: 'error', code: 'speech-finish-timeout', text: 'Finishing transcription took too long. Your existing text is kept. Try a smaller speech model in Settings → Voice.' });
        active.cancelled = true;
        active.inference?.controller.abort();
      }, FINISH_TIMEOUT_MS);
      try {
        if (decoding) {
          this.emit(active, { type: 'processing' });
          await decoding.done;
        }
        while (active.sampleCount > 0 && !active.cancelled) await this.infer(active, true);
        if (emitStopped) this.emit(active, { type: 'stopped', completed: true });
        return true;
      } finally {
        clearTimeout(timeout);
        this.drainingSessions.delete(active.sessionId);
      }
    })();
    return active.stopPromise;
  }

  shutdown() {
    this.closed = true;
    this.models.shutdown();
    this.pendingStart?.controller.abort();
    this.pendingStart = null;
    this.transcribe.stop();
    for (const draining of this.drainingSessions.values()) {
      draining.cancelled = true;
      draining.inference?.controller.abort();
    }
    if (this.session) {
      this.session.cancelled = true;
      this.session.inference?.controller.abort();
    }
    this.session = null;
    const child = this.server;
    this.server = null;
    this.serverPort = 0;
    this.serverRequestPath = '';
    this.serverHasAudioContext = false;
    try { child?.kill(); } catch { }
  }
}

module.exports = { SpeechDictation };
