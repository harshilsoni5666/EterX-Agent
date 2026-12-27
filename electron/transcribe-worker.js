'use strict';

const os = require('node:os');
const { pathToFileURL } = require('node:url');

const port = process.parentPort;
let loadedModel;
let session;
let pending = Promise.resolve();
const jobs = new Map();

function disposeLoaded() {
  const currentSession = session;
  const currentModel = loadedModel;
  session = null;
  loadedModel = null;
  try { currentSession?.dispose?.(); } catch { }
  try { currentModel?.dispose?.(); } catch { }
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    for (const controller of jobs.values()) controller.abort();
    jobs.clear();
    disposeLoaded();
    process.exit(0);
  });
}

port.on('message', ({ data }) => {
  if (data.type === 'cancel') {
    jobs.get(data.id)?.abort();
    return;
  }
  const controller = new AbortController();
  jobs.set(data.id, controller);
  pending = pending.then(async () => {
    try {
      controller.signal.throwIfAborted();
      if (data.type === 'load') {
        disposeLoaded();
        const { bindingPath } = data;
        const { TranscribeModel } = await import(bindingPath ? pathToFileURL(bindingPath).href : 'transcribe-cpp');
        loadedModel = await TranscribeModel.load(data.file, { backend: data.cpuOnly ? 'cpu' : 'auto' });
        const nThreads = Math.max(1, Math.min(8, Math.floor(os.availableParallelism() * 0.75)));
        session = loadedModel.createSession({ nThreads });
        port.postMessage({ id: data.id });
      } else if (data.type === 'decode') {
        if (!session) throw new Error('The local speech model is not loaded.');
        const pcm = new Float32Array(data.samples.length);
        for (let i = 0; i < pcm.length; i++) pcm[i] = data.samples[i] / 32768;
        const result = await session.run(pcm, {
          language: data.language === 'auto' ? undefined : data.language,
          timestamps: 'none',
          signal: controller.signal,
        });
        port.postMessage({ id: data.id, text: result.text.replace(/\s+/g, ' ').trim() });
      }
    } catch (error) {
      if (!controller.signal.aborted && typeof error?.partialResult?.text === 'string') {
        port.postMessage({ id: data.id, text: error.partialResult.text.replace(/\s+/g, ' ').trim() });
      } else {
        port.postMessage({ id: data.id, error: String(error?.message || error) });
      }
    } finally {
      jobs.delete(data.id);
    }
  });
});
