'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { WorkerPoolContext, useWorkerPool } from '@pierre/diffs/react';
import { WorkerPoolManager } from '@pierre/diffs/worker';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { DIFF_THEME_NAMES, PREFERRED_HIGHLIGHTER } from '../../lib/diff/syntax-highlighting';

export type ResolvedDiffTheme = 'light' | 'dark';

export function readDocumentTheme(): ResolvedDiffTheme {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

export function subscribeDocumentTheme(listener: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {};
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

export function useResolvedDiffTheme(): ResolvedDiffTheme {
  return useSyncExternalStore(subscribeDocumentTheme, readDocumentTheme, () => 'dark');
}

const DIFF_WORKER_IDLE_TTL_MS = 30_000;

function resolveDiffWorkerPoolSize() {
  const cores = typeof navigator === 'undefined' ? 4 : Math.max(1, navigator.hardwareConcurrency || 4);
  return Math.max(2, Math.min(6, Math.floor(cores / 2)));
}

let sharedWorkerPool:
  | {
      readonly pool: WorkerPoolManager;
      readonly unsubscribeTheme: () => void;
      consumers: number;
      idleTimer: ReturnType<typeof setTimeout> | undefined;
    }
  | undefined;

function applyDiffWorkerTheme(pool: WorkerPoolManager) {
  const themeName = DIFF_THEME_NAMES[readDocumentTheme()];
  void (async () => {
    try {
      const current = pool.getDiffRenderOptions();
      if (current.theme === themeName) return;
      await pool.setRenderOptions({ ...current, theme: themeName });
    } catch {
      // Fallback to inline highlighting when worker updates fail.
    }
  })();
}

function createDiffWorkerPool(poolSize: number) {
  const themeName = DIFF_THEME_NAMES[readDocumentTheme()];
  const pool = new WorkerPoolManager(
    {
      workerFactory: () =>
        new Worker(new URL('@pierre/diffs/worker/worker.js', import.meta.url), {
          type: 'module',
        }),
      poolSize,
      totalASTLRUCacheSize: 240,
    },
    {
      theme: themeName,
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
      tokenizeMaxLineLength: 1_000,
      useTokenTransformer: true,
    },
  );
  const unsubscribeTheme = subscribeDocumentTheme(() => applyDiffWorkerTheme(pool));
  return {
    pool,
    unsubscribeTheme,
    consumers: 0,
    idleTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  };
}

function acquireDiffWorkerPool(poolSize: number) {
  const entry = (sharedWorkerPool ??= createDiffWorkerPool(poolSize));
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  entry.consumers += 1;
  return entry;
}

function subscribeSharedWorkerPool(onStoreChange: () => void) {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return () => {};
  let entry: ReturnType<typeof createDiffWorkerPool> | undefined;
  try {
    entry = acquireDiffWorkerPool(resolveDiffWorkerPoolSize());
  } catch {
    return () => {};
  }
  onStoreChange();
  return () => {
    if (!entry) return;
    entry.consumers -= 1;
    if (entry.consumers !== 0) return;
    entry.idleTimer = setTimeout(() => {
      entry!.idleTimer = undefined;
      entry!.unsubscribeTheme();
      entry!.pool.terminate();
      if (sharedWorkerPool === entry) sharedWorkerPool = undefined;
    }, DIFF_WORKER_IDLE_TTL_MS);
  };
}

export function useDiffWorkerPool() {
  return useSyncExternalStore(
    subscribeSharedWorkerPool,
    () => sharedWorkerPool?.pool,
    () => undefined,
  );
}

export function useDiffWorkerPoolReady(workerPool: WorkerPoolManager | undefined) {
  const [readyPool, setReadyPool] = useState<WorkerPoolManager>();
  const ready = workerPool
    ? readyPool === workerPool || workerPool.isInitialized() || !workerPool.isWorkingPool()
    : typeof window === 'undefined' || typeof Worker === 'undefined';

  useEffect(() => {
    if (ready || !workerPool) return;
    let mounted = true;
    const finish = () => {
      if (mounted) setReadyPool(workerPool);
    };
    void workerPool.initialize().then(finish, finish);
    return () => {
      mounted = false;
    };
  }, [ready, workerPool]);

  return ready;
}

function DiffWorkerReady({ children }: { children?: ReactNode }) {
  const ready = useDiffWorkerPoolReady(useWorkerPool());
  return ready ? (
    <>{children}</>
  ) : (
    <div className="eterx-workspace-empty" role="status">
      <p>Loading diff viewer…</p>
    </div>
  );
}

export function DiffWorkerPoolProvider({ children }: { children?: ReactNode }) {
  const workerPool = useDiffWorkerPool();
  return (
    <WorkerPoolContext.Provider value={workerPool}>
      <DiffWorkerReady>{children}</DiffWorkerReady>
    </WorkerPoolContext.Provider>
  );
}
