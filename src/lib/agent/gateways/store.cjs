'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// The event journal is durable and append-only. Scan backwards by bytes,
// then decode complete rows once so multibyte message text stays intact.
function readLastEvents(file, count) {
  const descriptor = fs.openSync(file, 'r');
  try {
    let position = fs.fstatSync(descriptor).size;
    let newlines = 0;
    const chunks = [];
    while (position > 0 && newlines <= count) {
      const length = Math.min(position, 64 * 1024);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const read = fs.readSync(descriptor, chunk, offset, length - offset, position + offset);
        if (!read) throw new Error('The gateway event journal changed during a read.');
        offset += read;
      }
      for (let index = length - 1; index >= 0; index--) {
        if (chunk[index] === 10 && ++newlines > count) {
          chunks.push(chunk.subarray(index + 1));
          break;
        }
      }
      if (newlines <= count) chunks.push(chunk);
    }
    const events = [];
    for (const row of Buffer.concat(chunks.reverse()).toString('utf8').trim().split(/\r?\n/).slice(-count)) {
      if (!row) continue;
      try {
        const event = JSON.parse(row);
        if (event && typeof event === 'object') events.push(event);
      } catch { /* An interrupted final row cannot invalidate older messages. */ }
    }
    return events;
  } finally { fs.closeSync(descriptor); }
}

class GatewayStore {
  constructor(root) {
    this.root = root;
    this.eventsPath = path.join(root, 'events.jsonl');
    this.conversationsPath = path.join(root, 'conversations.json');
    this.acknowledgedPath = path.join(root, 'acknowledged.json');
    this.identitiesPath = path.join(root, 'identities.json');
    this.deliveriesPath = path.join(root, 'deliveries.json');
    this.seen = new Set();
    this.eventIndex = new Map();
    this.pendingEvents = new Map();
    this.pendingDeliveries = new Map();
    this.deliveryKeys = new Map();
    this.deliverySummary = null;
    this.recent = null;
    this.acknowledged = new Set();
    this.conversations = new Map();
    this.identities = new Map();
    this.deliveries = new Map();
    this.eventCount = 0;
    this.load();
  }

  load() {
    fs.mkdirSync(this.root, { recursive: true });
    try {
      for (const event of readLastEvents(this.eventsPath, 10000)) {
        if (event.dedupeKey) this.seen.add(event.dedupeKey);
        if (event.id) this.eventIndex.set(event.id, event);
        this.eventCount = Math.max(this.eventCount + 1, Number(event.cursor || 0));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[gateway-store] Could not load events:', error.message);
    }
    try {
      const rows = JSON.parse(fs.readFileSync(this.conversationsPath, 'utf8'));
      for (const item of Array.isArray(rows) ? rows : []) this.conversations.set(item.id, item);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[gateway-store] Could not load conversations:', error.message);
    }
    try {
      const ids = JSON.parse(fs.readFileSync(this.acknowledgedPath, 'utf8'));
      for (const id of Array.isArray(ids) ? ids.slice(-10000) : []) this.acknowledged.add(String(id));
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[gateway-store] Could not load acknowledgements:', error.message);
    }
    for (const [id, event] of this.eventIndex) {
      if (event.direction !== 'outbound' && !this.acknowledged.has(id)) this.pendingEvents.set(id, event);
    }
    for (const [target, collection] of [[this.identitiesPath, this.identities], [this.deliveriesPath, this.deliveries]]) {
      try {
        const rows = JSON.parse(fs.readFileSync(target, 'utf8'));
        for (const item of Array.isArray(rows) ? rows : []) if (item?.id) {
          if (collection === this.deliveries && item.status === 'sending') { item.status = 'retrying'; item.nextAttemptAt = Date.now(); }
          collection.set(String(item.id), item);
          if (collection === this.deliveries) {
            this.indexDelivery(item);
            this.rememberDeliveryKey(item);
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`[gateway-store] Could not load ${path.basename(target)}:`, error.message);
      }
    }
  }

  append(event) {
    if (!event?.dedupeKey || this.seen.has(event.dedupeKey)) return { accepted: false, duplicate: true };
    event.cursor = this.eventCount + 1;
    fs.appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
    // Only suppress retries after the journal append actually succeeded.
    this.seen.add(event.dedupeKey);
    this.eventCount = event.cursor;
    this.recent = null;
    this.eventIndex.set(event.id, event);
    if (event.direction !== 'outbound' && !this.acknowledged.has(event.id)) this.pendingEvents.set(event.id, event);
    const current = this.conversations.get(event.conversationId);
    const conversation = {
      id: event.conversationId,
      platform: event.platform,
      externalId: event.externalConversationId || event.conversationId,
      title: event.direction === 'outbound' ? current?.title || event.conversationId : event.actor?.displayName || event.actor?.username || event.conversationId,
      lastMessageAt: event.receivedAt,
      lastMessagePreview: String(event.text || (event.attachments?.length ? '[Attachment]' : '')).slice(0, 180),
      unreadCount: (current?.unreadCount || 0) + (event.direction === 'outbound' ? 0 : 1),
      messageCount: (current?.messageCount || 0) + 1,
    };
    this.conversations.set(conversation.id, conversation);
    this.flushConversations();
    return { accepted: true, duplicate: false, conversation };
  }

  flushConversations() {
    this.sortedConversations = null;
    const temp = `${this.conversationsPath}.tmp-${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify([...this.conversations.values()]), { encoding: 'utf8', mode: 0o600 });
    this.backupBeforeReplace(this.conversationsPath);
    fs.renameSync(temp, this.conversationsPath);
  }

  listConversations() {
    this.sortedConversations ??= [...this.conversations.values()].sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    return this.sortedConversations.slice();
  }

  listEvents(limit = 100) {
    try {
      const stat = fs.statSync(this.eventsPath, { throwIfNoEntry: false });
      if (!stat) return [];
      const stamp = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
      if (this.recent?.stamp !== stamp) {
        this.recent = { stamp, rows: readLastEvents(this.eventsPath, 500).reverse() };
      }
      return this.recent.rows.slice(0, Math.max(1, Math.min(500, limit)));
    } catch { return []; }
  }

  listMessages(conversationId, limit = 100) {
    const target = String(conversationId || '');
    return this.listEvents(Math.max(500, limit * 10))
      .filter((event) => event.conversationId === target)
      .slice(0, Math.max(1, Math.min(500, limit)))
      .reverse();
  }

  pollEvents(afterCursor = 0, limit = 100) {
    const cursor = Math.max(0, Number(afterCursor) || 0);
    const events = this.listEvents(500).reverse().filter((event) => Number(event.cursor || 0) > cursor).slice(0, Math.max(1, Math.min(500, limit)));
    return { events, cursor: events.length ? Number(events[events.length - 1].cursor || cursor) : cursor };
  }

  listPending(limit = 100, accepts = () => true) {
    return [...this.pendingEvents.values()]
      .filter(event => accepts(event))
      .sort((left, right) => Number(Boolean(right.botId)) - Number(Boolean(left.botId)) || left.receivedAt - right.receivedAt)
      .slice(0, Math.max(1, Math.min(500, limit)));
  }

  acknowledge(eventId) {
    const id = String(eventId || '');
    if (!id) return false;
    if (this.acknowledged.has(id)) return true;
    const values = [...this.acknowledged, id].slice(-10000);
    const temp = `${this.acknowledgedPath}.tmp-${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify(values), { encoding: 'utf8', mode: 0o600 });
    this.backupBeforeReplace(this.acknowledgedPath);
    fs.renameSync(temp, this.acknowledgedPath);
    this.acknowledged.add(id);
    this.pendingEvents.delete(id);
    if (this.acknowledged.size > 10000) this.acknowledged.delete(this.acknowledged.values().next().value);
    return true;
  }

  markRead(conversationId) {
    const item = this.conversations.get(conversationId);
    if (!item) return false;
    if (!item.unreadCount) return true;
    item.unreadCount = 0;
    this.flushConversations();
    return true;
  }

  authorize(event, policy = 'open', allowlist = []) {
    const actorId = String(event?.actor?.id || '');
    const username = String(event?.actor?.username || '');
    const identityId = `${event.platform}:${actorId}`;
    if (policy === 'open') return { authorized: true, identityId };
    const allowed = new Set((Array.isArray(allowlist) ? allowlist : []).map((item) => String(item).trim().toLowerCase()).filter(Boolean));
    const normalizedUsername = username.toLowerCase().replace(/^@/, '');
    if (allowed.has(actorId.toLowerCase()) || (normalizedUsername && (allowed.has(normalizedUsername) || allowed.has(`@${normalizedUsername}`)))) {
      return { authorized: true, identityId };
    }
    const existing = this.identities.get(identityId);
    if (policy === 'allowlist') return { authorized: false, identityId, reason: 'not-allowlisted' };
    if (existing?.status === 'approved') return { authorized: true, identityId };
    if (existing?.status === 'denied') return { authorized: false, identityId, reason: 'denied' };
    if (existing?.status === 'pending') {
      existing.lastSeenAt = Date.now();
      this.flushCollection(this.identitiesPath, this.identities);
      return { authorized: false, identityId, reason: 'pairing-required', approval: existing };
    }
    const approval = {
      id: identityId,
      platform: event.platform,
      actorId,
      displayName: event.actor?.displayName || username || actorId,
      username: username || undefined,
      status: 'pending',
      code: String(crypto.randomInt(100000, 1000000)),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.identities.set(identityId, approval);
    this.flushCollection(this.identitiesPath, this.identities);
    return { authorized: false, identityId, reason: 'pairing-required', approval };
  }

  listApprovals() {
    this.sortedApprovals ??= [...this.identities.values()].sort((a, b) => Number(b.lastSeenAt || b.createdAt) - Number(a.lastSeenAt || a.createdAt));
    return this.sortedApprovals.slice();
  }

  pendingApprovalCount() {
    if (this.approvalCount === undefined) {
      this.approvalCount = 0;
      for (const item of this.identities.values()) if (item.status === 'pending') this.approvalCount++;
    }
    return this.approvalCount;
  }

  resolveApproval(identityId, approved) {
    const item = this.identities.get(String(identityId || ''));
    if (!item) return false;
    item.status = approved ? 'approved' : 'denied';
    item.resolvedAt = Date.now();
    delete item.code;
    this.flushCollection(this.identitiesPath, this.identities);
    return true;
  }

  rememberDeliveryKey(delivery) {
    if (!delivery.metadata?.deliveryKey) return;
    const key = JSON.stringify([delivery.platform, delivery.metadata.deliveryKey, delivery.target]);
    if (!this.deliveryKeys.has(key)) this.deliveryKeys.set(key, delivery);
  }

  createDelivery(platform, target, text, metadata = {}) {
    if (metadata.deliveryKey) {
      const previous = this.deliveryKeys.get(JSON.stringify([platform, metadata.deliveryKey, target]));
      if (previous) return previous;
    }
    const delivery = {
      id: crypto.randomUUID(), platform, target, text, metadata,
      status: 'pending', attempts: 0, createdAt: Date.now(), updatedAt: Date.now(), nextAttemptAt: Date.now(),
    };
    this.deliveries.set(delivery.id, delivery);
    this.rememberDeliveryKey(delivery);
    this.indexDelivery(delivery);
    this.flushCollection(this.deliveriesPath, this.deliveries);
    return delivery;
  }

  updateDelivery(deliveryId, patch) {
    const delivery = this.deliveries.get(String(deliveryId || ''));
    if (!delivery) return null;
    Object.assign(delivery, patch, { updatedAt: Date.now() });
    this.indexDelivery(delivery);
    this.flushCollection(this.deliveriesPath, this.deliveries);
    return delivery;
  }

  indexDelivery(delivery) {
    this.deliverySummary = null;
    if (delivery.status === 'pending' || delivery.status === 'retrying') this.pendingDeliveries.set(delivery.id, delivery);
    else this.pendingDeliveries.delete(delivery.id);
  }

  deliveryStatus() {
    if (this.deliverySummary) return this.deliverySummary;
    let pendingDeliveryCount = 0, failedDeliveryCount = 0, lastDeliveryError = null;
    for (const item of this.deliveries.values()) {
      if (['pending', 'sending', 'retrying'].includes(item.status)) pendingDeliveryCount++;
      if (item.status === 'failed') failedDeliveryCount++;
      if ((item.status === 'retrying' || item.status === 'failed') && item.error) lastDeliveryError = item.error;
    }
    return this.deliverySummary = { pendingDeliveryCount, failedDeliveryCount, lastDeliveryError };
  }

  listPendingDeliveries(limit = 100) {
    const now = Date.now();
    return [...this.pendingDeliveries.values()]
      .filter((item) => (item.status === 'pending' || item.status === 'retrying') && Number(item.nextAttemptAt || 0) <= now)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, Math.max(1, Math.min(500, limit)));
  }

  flushCollection(target, collection) {
    if (collection === this.identities) {
      this.sortedApprovals = null;
      this.approvalCount = undefined;
    }
    let rows = [...collection.values()];
    if (rows.length > 10000) {
      // Retain in-flight replies across restarts even during a long outage.
      // A newer message must not push an unsent one out of durable storage.
      const cutoff = rows.length - 10000;
      rows = collection === this.deliveries
        ? rows.filter((item, index) => index >= cutoff || item.status === 'sending' || this.pendingDeliveries.has(item.id))
        : rows.slice(cutoff);
    }
    const temp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify(rows), { encoding: 'utf8', mode: 0o600 });
    this.backupBeforeReplace(target);
    fs.renameSync(temp, target);
  }

  backupBeforeReplace(target) {
    if (!fs.existsSync(target)) return;
    try { fs.copyFileSync(target, `${target}.backup`); } catch { }
  }
}

module.exports = { GatewayStore };
