'use client';

import { useCallback, useEffect, useMemo, useSyncExternalStore, type RefObject } from 'react';
import { GIT_CHANGED_EVENT, readGit } from './git/client';
import type { GitRepository } from './git/types';
import { appStorage, subscribeAppStorageKeys } from './client-storage';
import { chatWorkspaceKey } from './chat-scope';
import { DEVELOPMENT_LINK_PREFIX, decodeDevelopmentLinks, type DevelopmentLink } from './development/links';

const BRANCH_STALE_MS = 30_000;
const MAX_BRANCH_REQUESTS = 4;
const branchCache = new Map<string, { branch: WorkspaceBranchInfo | undefined; fetchedAt: number }>();
const branchListeners = new Set<() => void>();
const visibleRoots = new Map<string, { path: string; count: number }>();
const inFlight = new Set<string>();
const waiting = new Set<string>();
const emptyBranches: ReadonlyMap<string, WorkspaceBranchInfo> = new Map();
let branchSnapshot = emptyBranches;

export interface WorkspaceBranchInfo {
  root: string;
  branch: string;
  detached: boolean;
}

function publishBranches() {
  branchSnapshot = new Map([...branchCache].flatMap(([key, entry]) => entry.branch ? [[key, entry.branch]] : []));
  branchListeners.forEach(listener => listener());
}

function drainBranchRequests() {
  for (const key of waiting) {
    if (inFlight.size >= MAX_BRANCH_REQUESTS) return;
    if (inFlight.has(key)) continue;
    waiting.delete(key);
    const workspace = visibleRoots.get(key);
    if (!workspace) continue;
    inFlight.add(key);
    void readGit<GitRepository>(workspace.path, 'repository', {}, AbortSignal.timeout(10_000)).then(status => {
      const branch = status.available
        ? { root: status.root, branch: status.branch || status.head.slice(0, 7), detached: status.detached }
        : undefined;
      const previous = branchCache.get(key)?.branch;
      branchCache.set(key, { branch, fetchedAt: Date.now() });
      if (branchCache.size > 128) {
        for (const cachedKey of branchCache.keys()) {
          if (visibleRoots.has(cachedKey)) continue;
          branchCache.delete(cachedKey);
          if (branchCache.size <= 128) break;
        }
      }
      if (previous?.branch !== branch?.branch || previous?.detached !== branch?.detached || previous?.root !== branch?.root
        || branchSnapshot.size > branchCache.size) publishBranches();
    }).catch(() => {
      // Keep a previously read branch when the local Git service is restarting.
    }).finally(() => {
      inFlight.delete(key);
      drainBranchRequests();
    });
  }
}

function refreshBranch(key: string) {
  if (!visibleRoots.has(key)) return;
  waiting.add(key);
  drainBranchRequests();
}

function retainRoot(path: string) {
  const key = chatWorkspaceKey(path);
  const existing = visibleRoots.get(key);
  if (existing) existing.count += 1;
  else visibleRoots.set(key, { path, count: 1 });
  const cached = branchCache.get(key);
  if ((!cached || Date.now() - cached.fetchedAt > BRANCH_STALE_MS) && !inFlight.has(key)) refreshBranch(key);
  return () => {
    const workspace = visibleRoots.get(key);
    if (!workspace || --workspace.count > 0) return;
    visibleRoots.delete(key);
    waiting.delete(key);
  };
}

export function useWorkspaceBranches(enabled: boolean): ReadonlyMap<string, WorkspaceBranchInfo> {
  useEffect(() => {
    if (!enabled) return;
    const onGitChanged = (event: Event) => {
      const root = (event as CustomEvent<{ root?: string }>).detail?.root;
      if (!root) return;
      const key = chatWorkspaceKey(root);
      for (const visibleKey of visibleRoots.keys()) {
        if (visibleKey === key || chatWorkspaceKey(branchCache.get(visibleKey)?.branch?.root) === key) refreshBranch(visibleKey);
      }
    };
    const onFocus = () => visibleRoots.forEach((_, key) => refreshBranch(key));
    window.addEventListener(GIT_CHANGED_EVENT, onGitChanged);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener(GIT_CHANGED_EVENT, onGitChanged);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled]);

  return useSyncExternalStore(
    useCallback(listener => {
      if (!enabled) return () => {};
      branchListeners.add(listener);
      return () => { branchListeners.delete(listener); };
    }, [enabled]),
    () => enabled ? branchSnapshot : emptyBranches,
    () => emptyBranches,
  );
}

type WorkspaceLease = { path: string; release?: () => void };
const observedRows = new Map<Element, WorkspaceLease>();
let viewportObserver: IntersectionObserver | undefined;

/** Read branches for the rows in or close to the viewport. */
export function useVisibleWorkspaceLease(ref: RefObject<HTMLElement | null>, workspacePath: string | null | undefined, enabled: boolean) {
  useEffect(() => {
    const row = ref.current;
    const path = workspacePath?.trim();
    if (!enabled || !row || !path) return;
    if (typeof IntersectionObserver === 'undefined') return retainRoot(path);
    viewportObserver ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        const lease = observedRows.get(entry.target);
        if (!lease) continue;
        if (entry.isIntersecting) lease.release ??= retainRoot(lease.path);
        else {
          lease.release?.();
          lease.release = undefined;
        }
      }
    }, { rootMargin: '160px 0px' });
    const lease: WorkspaceLease = { path };
    observedRows.set(row, lease);
    viewportObserver.observe(row);
    return () => {
      viewportObserver?.unobserve(row);
      observedRows.delete(row);
      lease.release?.();
    };
  }, [enabled, ref, workspacePath]);
}

export interface ChatDevelopmentSummary {
  pullRequests: DevelopmentLink[];
  issues: DevelopmentLink[];
}

export function useDevelopmentSummaries(enabled: boolean): ReadonlyMap<string, ChatDevelopmentSummary> {
  const snapshot = useSyncExternalStore(
    useCallback(listener => enabled
      ? subscribeAppStorageKeys(key => key.startsWith(DEVELOPMENT_LINK_PREFIX), listener)
      : () => {}, [enabled]),
    () => enabled ? JSON.stringify(appStorage.entries(DEVELOPMENT_LINK_PREFIX)) : '[]',
    () => '[]',
  );
  return useMemo(() => {
    const result = new Map<string, ChatDevelopmentSummary>();
    for (const [key, raw] of JSON.parse(snapshot) as [string, string][]) {
      const links = decodeDevelopmentLinks(raw);
      if (!links.length) continue;
      result.set(key.slice(DEVELOPMENT_LINK_PREFIX.length), {
        pullRequests: links.filter(link => link.item.kind === 'pull-request'),
        issues: links.filter(link => link.item.kind === 'issue'),
      });
    }
    return result;
  }, [snapshot]);
}

