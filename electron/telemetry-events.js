const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const maxAge = 90 * 86_400_000;
const maxPending = 2_000;
const batchSize = 64;

function createDesktopTelemetry({ dataDirectory, enabled, deliver }) {
  const spool = () => path.join(dataDirectory(), 'telemetry', 'desktop-events.jsonl');
  let queue;
  let timer;
  let sending = false;
  let delay = 1_000;

  function load() {
    if (queue) return queue;
    queue = [];
    try {
      const file = spool();
      if (fs.statSync(file).size > 1_000_000) return queue;
      const cutoff = Date.now() - maxAge;
      for (const line of fs.readFileSync(file, 'utf8').trim().split('\n').slice(-maxPending)) {
        try {
          const event = JSON.parse(line);
          if (typeof event.id === 'string' && event.at >= cutoff) queue.push(event);
        } catch { /* The last line may have been interrupted by shutdown. */ }
      }
    } catch { /* No pending events on a fresh installation. */ }
    return queue;
  }

  function replace(events) {
    const file = spool();
    if (!events.length) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, events.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      try { fs.rmSync(temp, { force: true }); } catch { /* Renaming removes it on success. */ }
    }
  }

  function wake(wait = 1_000) {
    if (timer || sending || !load().length) return;
    timer = setTimeout(() => { timer = undefined; void drain(); }, wait);
    timer.unref();
  }

  async function drain() {
    if (sending) return;
    if (!enabled()) {
      queue = [];
      try { replace(queue); } catch { /* Try again on the next app start. */ }
      return;
    }
    const batch = load().filter(event => event.at >= Date.now() - maxAge).slice(0, batchSize);
    if (!batch.length) {
      queue = [];
      try { replace(queue); } catch { /* Expired records won't be delivered. */ }
      return;
    }
    sending = true;
    try {
      await deliver(batch);
      const ids = new Set(batch.map(event => event.id));
      const remaining = load().filter(event => !ids.has(event.id) && event.at >= Date.now() - maxAge);
      queue = remaining;
      replace(remaining);
      delay = 1_000;
    } catch {
      delay = Math.min(delay * 2, 30_000);
    } finally {
      sending = false;
      wake(delay);
    }
  }

  return {
    wake,
    record(value) {
      if (!enabled()) return;
      const event = { ...value, id: randomUUID(), at: Date.now() };
      const active = load();
      active.push(event);
      try {
        if (active.length > maxPending) {
          active.splice(0, active.length - maxPending);
          replace(active);
        } else {
          const file = spool();
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
        }
      } catch { /* Keep the event available in this process if disk writing fails. */ }
      wake();
    },
  };
}

module.exports = { createDesktopTelemetry };
