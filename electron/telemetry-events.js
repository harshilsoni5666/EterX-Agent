const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const maxAge = 90 * 86_400_000;
const maxPending = 2_000;
const batchSize = 64;
const maxSpoolBytes = 4 * 1024 * 1024;

function replaceFile(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* Renaming removes it on success. */ }
  }
}

// Persist evidence before starting the runtime or creating any new user settings.
function rememberDesktopProfile(dataRoot, version, hasProfile, previousVersion) {
  const file = path.join(dataRoot, 'desktop-profile-origin.json');
  if (fs.existsSync(file)) return;
  replaceFile(file, JSON.stringify({ version, firstLaunch: !hasProfile && !previousVersion, previousVersion, at: Date.now() }));
}

function readSpool(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const offset = Math.max(0, size - maxSpoolBytes);
    const bytes = Buffer.allocUnsafe(size - offset);
    const read = fs.readSync(fd, bytes, 0, bytes.length, offset);
    const text = bytes.toString('utf8', 0, read);
    return { text: offset ? text.slice(text.indexOf('\n') + 1) : text, truncated: offset > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function createDesktopTelemetry({ dataDirectory, enabled, deliver }) {
  const spool = () => path.join(dataDirectory(), 'telemetry', 'desktop-events.jsonl');
  let queue;
  let timer;
  let sending = false;
  let delay = 1_000;
  let dirty = false;

  function load() {
    if (queue) return queue;
    queue = [];
    try {
      const file = spool();
      const { text, truncated } = readSpool(file);
      const cutoff = Date.now() - maxAge;
      const lines = text.trim().split('\n');
      dirty = truncated || lines.length > maxPending;
      for (const line of lines.slice(-maxPending)) {
        try {
          const event = JSON.parse(line);
          if (typeof event?.id === 'string' && typeof event.at === 'number' && event.at >= cutoff) queue.push(event);
          else dirty = true;
        } catch { dirty = true; }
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
    replaceFile(file, events.map(event => JSON.stringify(event)).join('\n') + '\n');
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
      const receipt = await deliver(batch);
      if (receipt?.ok !== true) throw new Error('The local telemetry runtime did not acknowledge the batch.');
      const ids = new Set(batch.map(event => event.id));
      const remaining = load().filter(event => !ids.has(event.id) && event.at >= Date.now() - maxAge);
      replace(remaining);
      queue = remaining;
      dirty = false;
      delay = 1_000;
    } catch {
      delay = Math.min(delay * 2, 30_000);
    } finally {
      sending = false;
      wake(delay + Math.random() * delay * 0.25);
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
          dirty = true;
        }
        if (dirty) {
          replace(active);
          dirty = false;
        } else {
          const file = spool();
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
        }
      } catch { dirty = true; }
      wake();
    },
  };
}

module.exports = { createDesktopTelemetry, rememberDesktopProfile };
