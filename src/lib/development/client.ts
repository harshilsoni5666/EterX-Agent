'use client';

import { useCallback, useEffect, useState } from 'react';
import { subscribeConnectorProfiles } from '../connectors/client';
import type { DevelopmentMutation, DevelopmentResult, DevelopmentScope, DevelopmentTarget } from './types';

async function decode<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'The development service could not complete this request.');
  return data as T;
}

export async function readDevelopment<T>(scope: DevelopmentScope, values: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const query = new URLSearchParams({
    root: scope.root, remote: scope.remote, ...(scope.tracker ? { tracker: scope.tracker } : {}),
    ...(scope.project ? { project: scope.project } : {}), ...values,
  });
  return decode<T>(await fetch('/api/development?' + query, { cache: 'no-store', signal }));
}

export async function mutateDevelopment(scope: DevelopmentScope, target: DevelopmentTarget, input: DevelopmentMutation) {
  try {
    return await decode<DevelopmentResult>(await fetch('/api/development', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope, targetKey: target.key, connectionVersion: target.connectionVersion, input, confirmed: true }),
    }));
  } catch (error) {
    if (error instanceof TypeError) throw new Error('Connection interrupted. Refresh before retrying. The provider may have accepted this action.');
    throw error;
  }
}

export function useDevelopmentRead<T>(scope: DevelopmentScope, values: Record<string, string> | null, enabled = true) {
  const key = values ? JSON.stringify([scope, values]) : '';
  const readsAccount = values?.action === 'context';
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: T; error?: string; revision: number }>();
  const refresh = useCallback(() => setRevision(current => current + 1), []);
  useEffect(() => enabled && readsAccount ? subscribeConnectorProfiles(refresh) : undefined, [enabled, readsAccount, refresh]);
  useEffect(() => {
    if (!key || !enabled) return;
    const controller = new AbortController();
    const [requestScope, requestValues] = JSON.parse(key) as [DevelopmentScope, Record<string, string>];
    void readDevelopment<T>(requestScope, requestValues, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ key, data, revision });
    }).catch(error => {
      if (!controller.signal.aborted) setResult(current => ({
        key, data: current?.key === key ? current.data : undefined,
        error: error instanceof Error ? error.message : 'Could not load this view.', revision,
      }));
    });
    return () => controller.abort();
  }, [key, revision, enabled]);
  const current = result?.key === key ? result : undefined;
  return { data: current?.data, error: current?.error, loading: enabled && Boolean(key) && current?.revision !== revision, refresh };
}
