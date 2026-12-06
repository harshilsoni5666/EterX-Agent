const ORDER_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ORDER_BASE = ORDER_ALPHABET.length;
const ORDER_MID_INDEX = Math.floor(ORDER_BASE / 2);

export const WORKING_EXIT_GRACE_MS = 2_000;
export const STALE_EXIT_MS = 60_000;

export type SidebarSectionId = 'pinned' | 'attention' | 'working' | 'snoozed' | 'settled';
export type SidebarFolderDotKind = 'attention' | 'failed' | 'unread' | 'working' | null;

function isValidOrderKey(key: string): boolean {
  if (!key) return false;
  for (let i = 0; i < key.length; i += 1) {
    if (ORDER_ALPHABET.indexOf(key[i]) < 0) return false;
  }
  return true;
}

/**
 * Compute a lexicographical midpoint key strictly between `before` and `after`.
 * Adapted for stable client-persisted drag ordering without renumbering sibling rows.
 */
export function pinOrderKeyBetween(before: string | null | undefined, after: string | null | undefined): string | null {
  const low = before ?? '';
  const high = after ?? '';
  if (before && !isValidOrderKey(before)) return null;
  if (after && !isValidOrderKey(after)) return null;
  if (before && after && low >= high) return null;

  let prefix = '';
  const maxLen = Math.max(low.length, high.length) + 1;
  for (let depth = 0; depth < maxLen; depth += 1) {
    const lowIndex = depth < low.length ? ORDER_ALPHABET.indexOf(low[depth]) : 0;
    const highIndex = depth < high.length ? ORDER_ALPHABET.indexOf(high[depth]) : ORDER_BASE;
    if (highIndex - lowIndex > 1) {
      const key = prefix + ORDER_ALPHABET[Math.floor((lowIndex + highIndex) / 2)];
      return (!before || key > before) && (!after || key < after) ? key : null;
    }
    prefix += ORDER_ALPHABET[lowIndex];
  }

  const key = prefix + ORDER_ALPHABET[ORDER_MID_INDEX];
  return (!before || key > before) && (!after || key < after) ? key : null;
}

export function planSidebarReorder(ids: readonly string[], movedId: string, insertAt: number, orderKeys: ReadonlyMap<string, string>) {
  const siblings = ids.filter(id => id !== movedId);
  const index = Math.max(0, Math.min(insertAt, siblings.length));
  const before = siblings[index - 1];
  const after = siblings[index];
  const beforeKey = before ? orderKeys.get(before) : undefined;
  const afterKey = after ? orderKeys.get(after) : undefined;
  const key = (!before || beforeKey) && (!after || afterKey) ? pinOrderKeyBetween(beforeKey, afterKey) : null;
  if (key && key.length < 32) return new Map([[movedId, key]]);
  siblings.splice(index, 0, movedId);
  return new Map(siblings.map((id, position) => [id, ((position + 1) * 128).toString(36).padStart(8, '0')]));
}

export function sortChatsWithOrderKeys<T extends { id: string; updatedAt: number }>(
  items: readonly T[],
  getOrderKey: (item: T) => string | undefined | null,
  fallbackSort: 'recent' | 'oldest' | 'title' = 'recent',
  getTitle: (item: T) => string = item => (item as { title?: string }).title ?? '',
): T[] {
  return [...items].sort((left, right) => {
    const leftKey = getOrderKey(left);
    const rightKey = getOrderKey(right);
    if (leftKey && rightKey && leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    if (leftKey && !rightKey) return -1;
    if (!leftKey && rightKey) return 1;
    if (fallbackSort === 'oldest') return left.updatedAt - right.updatedAt || left.id.localeCompare(right.id);
    if (fallbackSort === 'title') return getTitle(left).localeCompare(getTitle(right)) || right.updatedAt - left.updatedAt;
    return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id);
  });
}

/**
 * Prevent flickering between Working and Attention Needed across brief multi-turn gaps or tool handoffs.
 * Exited runs stay visually inside Working for WORKING_EXIT_GRACE_MS unless stale past STALE_EXIT_MS.
 */
export class WorkingExitGraceTracker {
  private readonly records = new Map<string, { working: boolean; deadline?: number }>();

  evaluate(
    items: ReadonlyArray<{ id: string; isWorking: boolean; lastEndedAt?: number | null; forceImmediateExit?: boolean }>,
    now = Date.now(),
  ): { workingIds: Set<string>; nextCheckAt: number | null } {
    const workingIds = new Set<string>();
    const activeSet = new Set<string>();
    let nextCheckAt = Infinity;

    for (const item of items) {
      activeSet.add(item.id);
      if (item.isWorking) {
        this.records.set(item.id, { working: true });
        workingIds.add(item.id);
        continue;
      }

      if (item.forceImmediateExit) {
        this.records.delete(item.id);
        continue;
      }

      const previous = this.records.get(item.id);
      const endedAt = item.lastEndedAt && Number.isFinite(item.lastEndedAt) ? item.lastEndedAt : null;
      const deadline = previous?.working && (endedAt === null || endedAt > now - STALE_EXIT_MS)
        ? now + WORKING_EXIT_GRACE_MS
        : previous?.deadline;
      if (deadline !== undefined && deadline > now) {
        this.records.set(item.id, { working: false, deadline });
        workingIds.add(item.id);
        if (deadline < nextCheckAt) nextCheckAt = deadline;
      } else {
        this.records.delete(item.id);
      }
    }

    for (const key of this.records.keys()) {
      if (!activeSet.has(key)) this.records.delete(key);
    }

    return { workingIds, nextCheckAt: Number.isFinite(nextCheckAt) ? nextCheckAt : null };
  }

  clear(id?: string) {
    if (id) this.records.delete(id);
    else this.records.clear();
  }
}

export function shouldRecedeSidebarRow(input: {
  group: SidebarSectionId;
  hasUnread?: boolean;
  isActive?: boolean;
  isSelected?: boolean;
  needsAttention?: boolean;
  isWoke?: boolean;
}): boolean {
  if (input.isActive || input.isSelected || input.needsAttention || input.isWoke || input.hasUnread) {
    return false;
  }
  return input.group === 'working' || input.group === 'attention' || input.group === 'snoozed' || input.group === 'settled';
}

export function resolveSidebarFolderDot(
  rows: ReadonlyArray<{
    status?: string;
    hasUnread?: boolean;
    isWorking?: boolean;
  }>,
): SidebarFolderDotKind {
  let hasFailed = false;
  let hasUnread = false;
  let hasWorking = false;
  for (const row of rows) {
    if (row.status === 'input' || row.status === 'approval') return 'attention';
    if (row.status === 'failed') hasFailed = true;
    else if (row.status === 'woke' || row.hasUnread) hasUnread = true;
    else if (row.isWorking || row.status === 'working' || row.status === 'queued') hasWorking = true;
  }
  if (hasFailed) return 'failed';
  if (hasUnread) return 'unread';
  if (hasWorking) return 'working';
  return null;
}

export type ForwardNavigationTarget =
  | { kind: 'chat'; chatId: string }
  | { kind: 'new-chat'; projectPath?: string | null };

/**
 * Predict the best destination after settling or snoozing the active chat so the user is never stranded on a dismissed thread.
 */
export function planForwardNavigation(input: {
  activeChatId: string | null;
  dismissedIds: ReadonlySet<string>;
  orderedVisibleLists: ReadonlyArray<ReadonlyArray<{ id: string }>>;
  fallbackProjectPath?: string | null;
}): ForwardNavigationTarget | null {
  if (!input.activeChatId || !input.dismissedIds.has(input.activeChatId)) return null;

  for (const list of input.orderedVisibleLists) {
    const index = list.findIndex(item => item.id === input.activeChatId);
    if (index < 0) continue;
    for (let cursor = index + 1; cursor < list.length; cursor += 1) {
      if (!input.dismissedIds.has(list[cursor].id)) {
        return { kind: 'chat', chatId: list[cursor].id };
      }
    }
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      if (!input.dismissedIds.has(list[cursor].id)) {
        return { kind: 'chat', chatId: list[cursor].id };
      }
    }
  }

  for (const list of input.orderedVisibleLists) {
    for (const item of list) {
      if (!input.dismissedIds.has(item.id)) {
        return { kind: 'chat', chatId: item.id };
      }
    }
  }

  return { kind: 'new-chat', projectPath: input.fallbackProjectPath };
}
