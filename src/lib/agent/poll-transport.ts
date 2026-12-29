import { yieldToMainThread } from '../yield-to-main';

interface PollRequest {
  chatId: string;
  after: number;
  runId?: string;
  snapshotOnly?: boolean;
}

interface PollWaiter {
  after: number;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface Subscription {
  key: string;
  request: PollRequest;
  waiters: Set<PollWaiter>;
  traces: Map<number, any>;
  traceRecords: Map<number, { chars: number; references: number }>;
  latest: any;
  version: number;
  deliveredVersion: number;
  touchedAt: number;
  bufferedChars: number;
  replayNeeded: boolean;
  epoch: number;
}

const MAX_SUBSCRIPTIONS = 128;
const MAX_CHANNELS = 2;
const MAX_BUFFERED_TRACES = 4096;
const MAX_BUFFERED_CHARS = 4 * 1024 * 1024;
const abortError = () => new DOMException('Polling request was aborted.', 'AbortError');
const subscriptionKey = (request: PollRequest) => JSON.stringify([request.chatId, request.runId || '', !!request.snapshotOnly]);

/**
 * The HTTP connection streams independently addressed records, not one JSON
 * array that waits for its slowest task. Existing cursor-based consumers can
 * await their own next record while up to 128 chats share one connection.
 * Cursors are acknowledged by the next consumer request, never by receipt on
 * the wire: interrupted UI commits can therefore replay without losing rows.
 */
class LivePollChannel {
  readonly subscriptions = new Map<string, Subscription>();
  constructor(readonly prefersSnapshots: boolean) {}
  private controller: AbortController | null = null;
  private generation = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private bufferedChars = 0;

  reconnect() {
    if (this.subscriptions.size) this.scheduleReconnect();
  }

  private clearBufferedTraces(entry: Subscription) {
    this.bufferedChars = Math.max(0, this.bufferedChars - entry.bufferedChars);
    entry.bufferedChars = 0;
    entry.traces.clear();
    entry.traceRecords.clear();
  }

  private removeBufferedTrace(entry: Subscription, index: number) {
    const record = entry.traceRecords.get(index);
    const chars = record && --record.references === 0 ? record.chars : 0;
    entry.traces.delete(index);
    entry.traceRecords.delete(index);
    entry.bufferedChars = Math.max(0, entry.bufferedChars - chars);
    this.bufferedChars = Math.max(0, this.bufferedChars - chars);
  }

  request(request: PollRequest, signal: AbortSignal): Promise<any> {
    if (signal.aborted) return Promise.reject(abortError());
    const key = subscriptionKey(request);
    let entry = this.subscriptions.get(key);
    if (!entry) {
      entry = {
        key, request: { ...request }, waiters: new Set(), traces: new Map(), traceRecords: new Map(), latest: null,
        version: 0, deliveredVersion: 0, touchedAt: Date.now(), bufferedChars: 0,
        replayNeeded: false, epoch: 0,
      };
      this.subscriptions.set(key, entry);
      this.scheduleReconnect();
    } else if (request.after < entry.request.after || (!request.runId && entry.latest?.runId && !entry.waiters.size)) {
      // A recovery reader needs older history. Invalidate records from the
      // previous subscription before reconnecting it at the earlier cursor.
      entry.request.after = request.after;
      this.reset(entry);
      this.scheduleReconnect();
    } else if (!entry.waiters.size) {
      entry.request.after = request.after;
      for (const index of entry.traces.keys()) {
        if (index <= request.after && !(index === -1 && request.after === -1)) this.removeBufferedTrace(entry, index);
      }
      if (!entry.traces.size) this.clearBufferedTraces(entry);
      if (entry.replayNeeded) {
        this.reset(entry);
        this.scheduleReconnect();
      }
    }
    entry.touchedAt = Date.now();
    if (!this.controller) this.scheduleReconnect();
    const subscription = entry;
    return new Promise((resolve, reject) => {
      const abort = () => {
        subscription.waiters.delete(waiter);
        waiter.cleanup();
        reject(abortError());
        if (!subscription.waiters.size && this.subscriptions.get(key) === subscription) {
          this.clearBufferedTraces(subscription);
          this.subscriptions.delete(key);
          // A one-shot read has no server waiter to detach. Let the other
          // readers finish without restarting their download.
          if (!request.snapshotOnly || !this.subscriptions.size) this.scheduleReconnect();
        }
      };
      const waiter: PollWaiter = {
        after: request.after, resolve, reject,
        cleanup: () => signal.removeEventListener('abort', abort),
      };
      signal.addEventListener('abort', abort, { once: true });
      subscription.waiters.add(waiter);
      this.deliver(subscription);
    });
  }

  private reset(entry: Subscription) {
    entry.epoch += 1;
    this.clearBufferedTraces(entry);
    entry.latest = null;
    entry.replayNeeded = false;
    entry.deliveredVersion = entry.version;
  }

  private deliver(entry: Subscription) {
    if (!entry.latest || !entry.waiters.size) return;
    if (entry.version <= entry.deliveredVersion) {
      let pending = false;
      for (const waiter of entry.waiters) {
        for (const index of entry.traces.keys()) {
          if (index > waiter.after || (index === -1 && waiter.after === -1)) { pending = true; break; }
        }
        if (pending) break;
      }
      if (!pending) return;
    }
    // The usual frame contains one cumulative row. Sort only the keys
    // for larger replays, which can arrive out of presentation order.
    const indices = Array.from(entry.traces.keys());
    if (indices.length > 1) indices.sort((left, right) => left - right);
    for (const waiter of entry.waiters) {
      waiter.cleanup();
      if (entry.latest._pollError) waiter.reject(new Error(entry.latest._pollError));
      else {
        const traces = [];
        for (const index of indices) {
          // A recovered opening request uses index -1 on a full replay.
          if (index > waiter.after || (index === -1 && waiter.after === -1)) traces.push(entry.traces.get(index));
        }
        waiter.resolve({ ...entry.latest, traces });
      }
    }
    entry.waiters.clear();
    entry.deliveredVersion = entry.version;
    entry.touchedAt = Date.now();
    if (!entry.request.snapshotOnly && !entry.latest._pollError) this.scheduleExpiry();
  }

  private receive(entry: Subscription, payload: any, wireChars?: number) {
    if (!payload || typeof payload !== 'object') throw new Error('Invalid live poll record.');
    if (!payload._pollError && (!Array.isArray(payload.traces) || !Number.isFinite(payload.maxIndex))) {
      throw new Error('Invalid live trace payload.');
    }
    if (entry.replayNeeded) return;
    if (entry.request.snapshotOnly && !payload._pollError && !payload.queueUnchanged && entry.waiters.size === 1) {
      // One-shot history has no acknowledgement or replay buffer. Already
      // ordered rows can go straight to their sole reader. Reordered, edited
      // or duplicate indices still need the general merge path below.
      const waiter = entry.waiters.values().next().value!;
      let previous = waiter.after === -1 ? -2 : waiter.after;
      let ordered = true;
      for (const trace of payload.traces) {
        const index = Number.isFinite(trace?._pollIdx) ? trace._pollIdx : trace?._traceIdx;
        if (!Number.isInteger(index) || index <= previous) { ordered = false; break; }
        previous = index;
      }
      if (ordered) {
        this.subscriptions.delete(entry.key);
        entry.waiters.clear();
        waiter.cleanup();
        waiter.resolve(payload);
        return;
      }
    }
    if (entry.latest && (String(entry.latest.runId || '') !== String(payload.runId || '') ||
      payload.maxIndex < entry.latest.maxIndex)) {
      this.clearBufferedTraces(entry);
    }
    let record: { chars: number; references: number } | undefined;
    for (const trace of payload.traces || []) {
      // Persisted rows keep their first presentation index while _pollIdx
      // advances with later chunks/settlement. Filtering by the first index
      // drops exactly those updates and can hide the completed answer.
      const index = Number.isFinite(trace?._pollIdx) ? trace._pollIdx : trace?._traceIdx;
      if (Number.isFinite(index) && (index > entry.request.after || (index === -1 && entry.request.after === -1))) {
        // Count retained rows, not total wire traffic. Replays, heartbeats,
        // and acknowledged prefixes must not exhaust a healthy chat's cap.
        // Account for the already-decoded wire record once. Re-stringifying
        // each cumulative answer/tool payload doubled JSON work in the UI.
        // A record stays charged until its last retained row is acknowledged;
        // this conservatively includes its metadata without undercounting.
        record ||= { chars: wireChars ?? JSON.stringify(payload).length, references: 0 };
        this.removeBufferedTrace(entry, index);
        entry.traces.set(index, trace);
        entry.traceRecords.set(index, record);
        if (record.references++ === 0) {
          entry.bufferedChars += record.chars;
          this.bufferedChars += record.chars;
        }
      }
    }
    const { traces: _traces, ...metadata } = payload;
    if (metadata.queueUnchanged === true) {
      const queue = entry.latest?.queuedFollowUps;
      if (!Array.isArray(queue) || queue.length !== metadata.pendingFollowUpCount) {
        throw new Error('Missing follow-up queue snapshot.');
      }
      metadata.queuedFollowUps = queue;
      delete metadata.queueUnchanged;
    }
    entry.latest = metadata;
    entry.version += 1;
    this.deliver(entry);
    if (entry.request.snapshotOnly || payload._pollError) {
      this.clearBufferedTraces(entry);
      this.subscriptions.delete(entry.key);
      return;
    }
    if (entry.traces.size > MAX_BUFFERED_TRACES || entry.bufferedChars > MAX_BUFFERED_CHARS || this.bufferedChars > 16 * 1024 * 1024) {
      // Bound consumers that stop acknowledging. The server remains the
      // durable owner; resume from the consumer's committed cursor on demand.
      this.clearBufferedTraces(entry);
      entry.latest = null;
      entry.replayNeeded = true;
      entry.epoch += 1;
    }
  }

  private scheduleExpiry() {
    if (this.expiryTimer) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      let changed = false;
      let pending = false;
      const now = Date.now();
      for (const [key, entry] of this.subscriptions) {
        if (entry.waiters.size) continue;
        if (now - entry.touchedAt < 2000) {
          pending = true;
          continue;
        }
        this.clearBufferedTraces(entry);
        this.subscriptions.delete(key);
        changed = true;
      }
      if (changed) this.scheduleReconnect();
      if (pending) this.scheduleExpiry();
    }, 2000);
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    // Only subscription changes reconnect HTTP. Token arrivals never do.
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, 0);
  }

  private async connect() {
    const generation = ++this.generation;
    this.controller?.abort();
    this.controller = null;
    const entries = [...this.subscriptions.values()].filter(entry => !entry.replayNeeded);
    if (!entries.length) return;
    const epochs = entries.map(entry => entry.epoch);
    const controller = new AbortController();
    this.controller = controller;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const dispatch = (index: number, result: any, wireChars?: number) => {
      const entry = entries[index];
      if (!entry || this.generation !== generation || this.subscriptions.get(entry.key) !== entry ||
        entry.epoch !== epochs[index]) return;
      try {
        this.receive(entry, result, wireChars);
      } catch (error) {
        // A bad record belongs to one subscription. Keep other chats' live
        // readers connected, and let this consumer retry its committed cursor.
        for (const waiter of entry.waiters) {
          waiter.cleanup();
          waiter.reject(error instanceof Error ? error : new Error(String(error)));
        }
        entry.waiters.clear();
        this.reset(entry);
        this.subscriptions.delete(entry.key);
      }
    };
    try {
      const response = await fetch('/api/agent/poll', {
        method: 'POST', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ terminalProxyCountsOnly: true, reuseQueuedFollowUps: true, requests: entries.map(entry => {
          // Buffered records survive a connection replacement. Resume the wire
          // after receipt while still acknowledging only committed UI cursors.
          // Joining/stopping one chat no longer replays every other chat's
          // uncommitted history. reset() discards this cursor on a real rewind.
          const received = entry.latest && !entry.latest._pollError;
          return {
            ...entry.request,
            runId: entry.request.runId || entry.latest?.runId || undefined,
            after: received ? entry.latest.maxIndex : Math.min(
              entry.request.after, ...[...entry.waiters].map(waiter => waiter.after),
            ),
          };
        }) }),
      });
      if (!response.ok) throw new Error(`Poll HTTP ${response.status}`);
      if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
        const payload = await response.json();
        if (!Array.isArray(payload.results) || payload.results.length !== entries.length) {
          throw new Error('Invalid batch poll response.');
        }
        payload.results.forEach((result: any, index: number) => dispatch(index, result));
        return;
      }
      if (!response.body) throw new Error('Live poll stream is unavailable.');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      // A single history record can span hundreds of network chunks. Scan
      // each chunk once and join at the delimiter instead of flattening and
      // re-scanning the entire unfinished JSON string on every read.
      const fragments: string[] = [];
      let pendingChars = 0;
      let sliceStartedAt = performance.now();
      while (this.generation === generation && !controller.signal.aborted) {
        const readStartedAt = performance.now();
        const chunk = await reader.read();
        // Time waiting on a quiet socket is not CPU work. Only a backlog of
        // already-available records needs cooperative processing slices.
        if (performance.now() - readStartedAt >= 1) sliceStartedAt = performance.now();
        const decoded = decoder.decode(chunk.value, { stream: !chunk.done });
        let newline: number;
        let offset = 0;
        while ((newline = decoded.indexOf('\n', offset)) >= 0) {
          let line = decoded.slice(offset, newline);
          if (fragments.length) {
            fragments.push(line);
            line = fragments.join('');
            fragments.length = 0;
            pendingChars = 0;
          }
          offset = newline + 1;
          if (!line.trim()) continue;
          const record = JSON.parse(line);
          dispatch(record.index, record.result, line.length);
          if (performance.now() - sliceStartedAt >= 6) {
            // Keep every record and its order, but let input and other live
            // consumers run between records in a large multi-chat catch-up.
            await yieldToMainThread();
            sliceStartedAt = performance.now();
            if (this.generation !== generation || controller.signal.aborted) return;
          }
        }
        if (offset < decoded.length) {
          fragments.push(decoded.slice(offset));
          pendingChars += decoded.length - offset;
          if (pendingChars > 32 * 1024 * 1024) throw new Error('Live poll record exceeded its buffer limit.');
        }
        if (chunk.done && !this.subscriptions.size) return;
        if (chunk.done) throw new Error('Live poll connection ended.');
      }
    } catch (error) {
      if (this.generation === generation) {
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const [index, entry] of entries.entries()) {
          if (this.subscriptions.get(entry.key) !== entry || entry.epoch !== epochs[index]) continue;
          for (const waiter of entry.waiters) { waiter.cleanup(); waiter.reject(failure); }
          entry.waiters.clear();
          if (entry.request.snapshotOnly) {
            this.clearBufferedTraces(entry);
            this.subscriptions.delete(entry.key);
          } else {
            entry.touchedAt = Date.now();
            this.scheduleExpiry();
          }
        }
      }
    } finally {
      void reader?.cancel().catch(() => undefined);
      controller.abort();
      if (this.generation === generation) {
        this.controller = null;
        if ([...this.subscriptions.values()].some(entry => entry.waiters.size)) this.scheduleReconnect();
      }
    }
  }
}

const channels: LivePollChannel[] = [];

export function reconnectAgentPollStreams() {
  channels.forEach(channel => channel.reconnect());
}

export function fetchBatchedAgentPoll(request: PollRequest, signal: AbortSignal): Promise<any> {
  if (signal.aborted) return Promise.reject(abortError());
  const key = subscriptionKey(request);
  let channel = channels.find(candidate => candidate.subscriptions.has(key));
  // Rehydrating many chats must not tear down the live token stream.
  // Both pools can still borrow the other channel at capacity.
  const snapshotOnly = !!request.snapshotOnly;
  channel ||= channels.find(candidate => candidate.prefersSnapshots === snapshotOnly && candidate.subscriptions.size < MAX_SUBSCRIPTIONS);
  if (!channel && channels.length < MAX_CHANNELS) {
    channel = new LivePollChannel(snapshotOnly);
    channels.push(channel);
  }
  channel ||= channels.find(candidate => candidate.subscriptions.size < MAX_SUBSCRIPTIONS);
  if (!channel) return Promise.reject(new Error('Live subscription capacity reached.'));
  return channel.request(request, signal);
}
