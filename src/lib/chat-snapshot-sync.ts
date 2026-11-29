type ChatRecord = { id: string };

/** Reconcile an authoritative list while keeping changes waiting to be saved. */
export function reconcileChatSnapshot<T extends ChatRecord>({
  localChats,
  storedChats,
  storedIds,
  previousStoredIds,
  pendingDeletions,
  isDirty,
  merge,
}: {
  localChats: readonly T[];
  storedChats: readonly T[];
  storedIds: ReadonlySet<string>;
  previousStoredIds: ReadonlySet<string>;
  pendingDeletions: ReadonlySet<string>;
  isDirty: (chat: T) => boolean;
  merge: (stored: T, local: T) => T;
}): { chats: T[]; restored: T[]; removedIds: Set<string> } {
  const removedIds = new Set([...previousStoredIds].filter(id => !storedIds.has(id)));
  const byId = new Map<string, T>();
  for (const chat of localChats) {
    if (!removedIds.has(chat.id) && !pendingDeletions.has(chat.id)) byId.set(chat.id, chat);
  }

  const restored: T[] = [];
  for (const stored of storedChats) {
    if (pendingDeletions.has(stored.id)) continue;
    const local = byId.get(stored.id);
    if (local && isDirty(local)) {
      byId.set(stored.id, merge(stored, local));
    } else {
      byId.set(stored.id, stored);
      restored.push(stored);
    }
  }

  return { chats: [...byId.values()], restored, removedIds };
}
