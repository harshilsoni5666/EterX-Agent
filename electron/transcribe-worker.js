'use strict';

const os = require('node:os');
const { pathToFileURL } = require('node:url');

const port = process.parentPort;
let session;
let pending = Promise.resolve();
const jobs = new Map();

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
        const { bindingPath } = data;
        const { TranscribeModel } = await import(bindingPath ? pathToFileURL(bindingPath).href : 'transcribe-cpp');
        const model = await TranscribeModel.load(data.file, { backend: data.cpuOnly ? 'cpu' : 'auto' });
        const nThreads = Math.max(1, Math.min(8, Math.floor(os.availableParallelism() * 0.75)));
        session = model.createSession({ nThreads });
        port.postMessage({ id: data.id });
      } else if (data.type === 'decode') {
        const pcm = Float32Array.from(data.samples, sample => sample / 32768);
        const result = await session.run(pcm, {
          language: data.language === 'auto' ? undefined : data.language,
          timestamps: 'none',
          signal: controller.signal,
        });
        port.postMessage({ id: data.id, text: result.text.replace(/\s+/g, ' ').trim() });
      }
    } catch (error) {
      port.postMessage({ id: data.id, error: String(error?.message || error) });
    } finally {
      jobs.delete(data.id);
    }
  });
});
