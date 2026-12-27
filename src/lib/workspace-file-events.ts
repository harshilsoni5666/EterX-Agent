'use client';

type Listener = () => void;
type FolderWatch = {
  id: string;
  path: string;
  callbacks: Set<Listener>;
  state: 'starting' | 'active' | 'unavailable';
};
const folders = new Map<string, FolderWatch>();
const watches = new Map<string, FolderWatch>();
let unsubscribe: (() => void) | undefined;

function attach(watch: FolderWatch) {
  const api = (window as any).electronAPI;
  watch.state = 'starting';
  void api.workspaceFilesWatch(watch.id, watch.path).then((started: boolean) => {
    if (!watches.has(watch.id)) {
      if (started) api.workspaceFilesUnwatch(watch.id);
    } else if (watch.state === 'starting') {
      watch.state = started ? 'active' : 'unavailable';
    }
  }).catch(() => { watch.state = 'unavailable'; });
}

function retryUnavailable() {
  for (const watch of watches.values()) {
    if (watch.state === 'unavailable') attach(watch);
  }
}

function dispatch(event: { id: string; unavailable?: boolean }) {
  const watch = watches.get(event.id);
  if (!watch) return;
  if (event.unavailable) watch.state = 'unavailable';
  for (const listener of Array.from(watch.callbacks)) {
    if (!watch.callbacks.has(listener)) continue;
    try { listener(); } catch (error) { console.warn('Folder refresh failed', error); }
  }
}

export function watchWorkspaceFolder(path: string, callback: Listener) {
  const api = (window as any).electronAPI;
  if (!api?.workspaceFilesWatch || !api.onWorkspaceFilesEvent || !path) return () => {};
  if (!watches.size) {
    unsubscribe = api.onWorkspaceFilesEvent(dispatch);
    window.addEventListener('focus', retryUnavailable);
  }
  let record = folders.get(path);
  if (!record) {
    record = { id: crypto.randomUUID(), path, callbacks: new Set(), state: 'starting' };
    folders.set(path, record);
    watches.set(record.id, record);
    attach(record);
  }
  const watch = record;
  // Two components can pass the same callback but own independent leases.
  const listener = () => callback();
  watch.callbacks.add(listener);
  return () => {
    if (!watch.callbacks.delete(listener) || watch.callbacks.size) return;
    watches.delete(watch.id);
    folders.delete(path);
    api.workspaceFilesUnwatch(watch.id);
    if (!watches.size) {
      unsubscribe?.();
      unsubscribe = undefined;
      window.removeEventListener('focus', retryUnavailable);
    }
  };
}
