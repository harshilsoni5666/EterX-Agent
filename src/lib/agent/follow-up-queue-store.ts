import fs from 'fs-extra';
import path from 'node:path';
import { getEterxWorkspaceDir } from './storage-paths';
import type { ChatPermissionMode } from '../chat-permissions';
import type { MainAgentMode } from './model-routing';

export type QueueLane = 'steering_handoff' | 'automatic' | 'message';

export interface PersistedQueuedRuntimeOverride {
  mode: MainAgentMode;
  selectedModelProvider: string;
  selectedModelName: string;
  thinkingLevel?: string;
  modelThinkingCapability?: any;
  modelWireCapabilities?: string[];
}

export interface PersistedQueuedFollowUp {
  id: string;
  runId: string;
  chatId: string;
  prompt: string;
  mediaAttachments: any[];
  createdAt: number;
  lane: QueueLane;
  queuePosition: number;
  steerWhenReadyRunId?: string;
  permissionMode?: ChatPermissionMode;
  steeringMessages?: Array<{ id: string; text: string; attachments?: any[]; createdAt?: number }>;
  /** Secrets/API keys are never written to disk; runtimeSettings are rehydrated on start. */
  runtimeOverride?: PersistedQueuedRuntimeOverride;
}

export interface PersistedQueueHold {
  held: boolean;
  reason?: string;
  updatedAt: number;
}

export interface PersistedQueueReceipt {
  id: string;
  runId: string;
  chatId: string;
  text: string;
  createdAt: number;
  attachmentCount: number;
  attachments?: any[];
  steeringIds?: string[];
  modelSelection?: string;
  thinkingLevel?: string;
  lane?: QueueLane;
  queuePosition?: number;
  steerWhenReadyRunId?: string;
}

export interface FollowUpQueueDiskState {
  version: 1;
  queues: Record<string, PersistedQueuedFollowUp[]>;
  heldChats: Record<string, PersistedQueueHold>;
  receipts: Record<string, PersistedQueueReceipt[]>;
  cancelledAdmissions: Record<string, string[]>;
}

const QUEUES_DIR = getEterxWorkspaceDir('.queues');
const QUEUE_FILE = path.join(QUEUES_DIR, 'follow-up-queue.json');
const WRITE_DEBOUNCE_MS = 120;
const MAX_RECEIPTS_PER_CHAT = 200;
const MAX_CANCELLED_PER_CHAT = 200;
const MAX_CANCELLED_CHATS = 200;

/**
 * Multi-lane starvation-free ordering inspired by T3 Code's QueuedRunOrder:
 * - `steering_handoff` always drains ahead of ordinary queued work so an
 *   already-accepted human correction is never delayed behind later follow-ups.
 * - `automatic` and `message` preserve their own queuePosition order within
 *   each lane and interleave by admission timestamp across lanes so neither
 *   lane can starve the other.
 */
export function orderQueuedFollowUps<
  T extends { lane?: QueueLane; queuePosition?: number; createdAt: number; steeringMessages?: unknown[] },
>(items: readonly T[]): T[] {
  if (items.length < 2) return items.slice();

  const laneOf = (item: T): QueueLane => {
    if (item.lane) return item.lane;
    return item.steeringMessages?.length ? 'steering_handoff' : 'message';
  };
  const byLanePosition = (left: T, right: T) =>
    (left.queuePosition ?? Number.MAX_SAFE_INTEGER) - (right.queuePosition ?? Number.MAX_SAFE_INTEGER) ||
    left.createdAt - right.createdAt;

  const steering = items.filter(item => laneOf(item) === 'steering_handoff').sort(byLanePosition);
  const automatic = items.filter(item => laneOf(item) === 'automatic').sort(byLanePosition);
  const messages = items.filter(item => laneOf(item) === 'message').sort(byLanePosition);

  if (automatic.length === 0) return steering.length ? [...steering, ...messages] : messages;
  if (messages.length === 0) return steering.length ? [...steering, ...automatic] : automatic;

  const ordered: T[] = [...steering];
  let autoIdx = 0;
  let msgIdx = 0;
  while (autoIdx < automatic.length || msgIdx < messages.length) {
    const autoItem = automatic[autoIdx];
    const msgItem = messages[msgIdx];
    if (!msgItem || (autoItem && autoItem.createdAt < msgItem.createdAt)) {
      ordered.push(autoItem);
      autoIdx += 1;
    } else {
      ordered.push(msgItem);
      msgIdx += 1;
    }
  }
  return ordered;
}

export function normalizeQueueLanePositions<
  T extends { lane?: QueueLane; queuePosition?: number; createdAt: number; steeringMessages?: unknown[] },
>(items: T[]): void {
  const laneCounts: Record<QueueLane, number> = {
    steering_handoff: 0,
    automatic: 0,
    message: 0,
  };
  for (const item of items) {
    const lane: QueueLane = item.lane ?? (item.steeringMessages?.length ? 'steering_handoff' : 'message');
    item.lane = lane;
    item.queuePosition = laneCounts[lane]++;
  }
}

function emptyState(): FollowUpQueueDiskState {
  return { version: 1, queues: {}, heldChats: {}, receipts: {}, cancelledAdmissions: {} };
}

function stripRuntimeSecrets(item: PersistedQueuedFollowUp): PersistedQueuedFollowUp {
  if (!item.runtimeOverride) return item;
  const {
    mode,
    selectedModelProvider,
    selectedModelName,
    thinkingLevel,
    modelThinkingCapability,
    modelWireCapabilities,
  } = item.runtimeOverride;
  return {
    ...item,
    runtimeOverride: {
      mode,
      selectedModelProvider,
      selectedModelName,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(modelThinkingCapability !== undefined ? { modelThinkingCapability } : {}),
      ...(Array.isArray(modelWireCapabilities) ? { modelWireCapabilities } : {}),
    },
  };
}

class FollowUpQueueStore {
  private writeTimer: NodeJS.Timeout | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingSnapshot: FollowUpQueueDiskState | null = null;
  private loaded = false;

  public loadSync(): FollowUpQueueDiskState {
    if (this.loaded) return emptyState();
    this.loaded = true;
    const candidates = [QUEUE_FILE, `${QUEUE_FILE}.backup`];
    for (const candidate of candidates) {
      try {
        if (!fs.existsSync(candidate)) continue;
        const raw = fs.readJsonSync(candidate) as Partial<FollowUpQueueDiskState>;
        if (!raw || typeof raw !== 'object') continue;
        return {
          version: 1,
          queues: raw.queues && typeof raw.queues === 'object' ? raw.queues : {},
          heldChats: raw.heldChats && typeof raw.heldChats === 'object' ? raw.heldChats : {},
          receipts: raw.receipts && typeof raw.receipts === 'object' ? raw.receipts : {},
          cancelledAdmissions: raw.cancelledAdmissions && typeof raw.cancelledAdmissions === 'object'
            ? raw.cancelledAdmissions
            : {},
        };
      } catch {
        // Fall through to backup file.
      }
    }
    return emptyState();
  }

  public scheduleSave(state: FollowUpQueueDiskState): void {
    const sanitizedQueues: Record<string, PersistedQueuedFollowUp[]> = {};
    for (const [chatId, items] of Object.entries(state.queues)) {
      if (items.length > 0) sanitizedQueues[chatId] = items.map(stripRuntimeSecrets);
    }
    const sanitizedHeld: Record<string, PersistedQueueHold> = {};
    for (const [chatId, hold] of Object.entries(state.heldChats)) {
      if (hold?.held) sanitizedHeld[chatId] = hold;
    }
    const sanitizedReceipts: Record<string, PersistedQueueReceipt[]> = {};
    for (const [chatId, entries] of Object.entries(state.receipts)) {
      if (entries.length > 0) sanitizedReceipts[chatId] = entries.slice(-MAX_RECEIPTS_PER_CHAT);
    }
    const sanitizedCancelled: Record<string, string[]> = {};
    const cancelledEntries = Object.entries(state.cancelledAdmissions).slice(-MAX_CANCELLED_CHATS);
    for (const [chatId, ids] of cancelledEntries) {
      if (ids.length > 0) sanitizedCancelled[chatId] = ids.slice(-MAX_CANCELLED_PER_CHAT);
    }

    this.pendingSnapshot = {
      version: 1,
      queues: sanitizedQueues,
      heldChats: sanitizedHeld,
      receipts: sanitizedReceipts,
      cancelledAdmissions: sanitizedCancelled,
    };
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      void this.flushPending();
    }, WRITE_DEBOUNCE_MS);
    this.writeTimer.unref?.();
  }

  public async flushPending(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    const snapshot = this.pendingSnapshot;
    if (!snapshot) {
      await this.writeChain;
      return;
    }
    this.pendingSnapshot = null;
    const serialized = JSON.stringify(snapshot);
    this.writeChain = this.writeChain
      .then(() => this.writeAtomic(serialized))
      .catch(error => {
        console.warn('[FollowUpQueueStore] Could not persist queue state:', error?.message || error);
      });
    await this.writeChain;
  }

  private async writeAtomic(serialized: string): Promise<void> {
    await fs.ensureDir(QUEUES_DIR);
    const tmpPath = path.join(QUEUES_DIR, `.follow-up-queue.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
    try {
      await fs.writeFile(tmpPath, serialized, 'utf8');
      await fs.copyFile(QUEUE_FILE, `${QUEUE_FILE}.backup`).catch(() => {});
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(tmpPath, QUEUE_FILE);
          return;
        } catch (error: any) {
          if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(error?.code)) throw error;
          await new Promise(resolve => setTimeout(resolve, 20 * 2 ** attempt));
        }
      }
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }
  }
}

const queueStoreGlobals = globalThis as typeof globalThis & { __eterxFollowUpQueueStore?: FollowUpQueueStore };
export const followUpQueueStore = queueStoreGlobals.__eterxFollowUpQueueStore ??= new FollowUpQueueStore();
