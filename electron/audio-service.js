'use strict';

let pendingRestart = null;

/**
 * Restarts Chromium's Linux audio utility process so PulseAudio/PipeWire
 * reconnects newly attached Bluetooth audio sources and sinks.
 *
 * @param {{ app?: any; kill?: (pid: number, signal?: string | number) => unknown; platform?: NodeJS.Platform }} [options]
 */
async function restartAudioService({ app, kill = process.kill, platform = process.platform } = {}) {
  if (platform !== 'linux' || !app || typeof app.getAppMetrics !== 'function') return false;
  if (pendingRestart) return pendingRestart;

  const audio = app.getAppMetrics().find(
    metric => metric && metric.type === 'Utility' && metric.serviceName === 'audio.mojom.AudioService',
  );
  if (!audio || typeof audio.pid !== 'number') return false;

  pendingRestart = new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      app.removeListener('child-process-gone', onGone);
      resolve(result);
    };
    const onGone = (_event, details) => {
      if (details?.type === 'Utility' && details?.serviceName === audio.serviceName) {
        finish(true);
      }
    };
    const timer = setTimeout(() => finish(false), 5000);
    app.on('child-process-gone', onGone);
    try {
      kill(audio.pid, 'SIGTERM');
    } catch {
      finish(false);
    }
  }).finally(() => {
    pendingRestart = null;
  });

  return pendingRestart;
}

module.exports = { restartAudioService };
