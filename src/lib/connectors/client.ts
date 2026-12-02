'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ConnectorRecord } from './store';

export type ConnectorProfile = Pick<ConnectorRecord, 'id' | 'kind' | 'connected' | 'baseUrl' | 'healthPath' | 'identity' | 'connectedAt' | 'lastCheckedAt' | 'lastError'>;
type Catalog = { connectors: Record<string, ConnectorProfile>; defaults: Record<string, { baseUrl: string; healthPath: string }> };
export type ConnectorSetup = {
  id: string; baseUrl?: string; healthPath?: string; token?: string; credentials?: Record<string, string>;
  authHeader?: string; tokenPrefix?: string; replaceCredentials?: boolean;
};
const eventName = 'eterx-connector-profile-changed';
const completeCatalog: Catalog = { connectors: {}, defaults: {} };

export function subscribeConnectorProfiles(listener: () => void) {
  window.addEventListener(eventName, listener);
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(eventName);
  if (channel) channel.onmessage = listener;
  return () => { window.removeEventListener(eventName, listener); channel?.close(); };
}

function notifyChange() {
  window.dispatchEvent(new Event(eventName));
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(eventName);
    channel.postMessage({ changed: true });
    channel.close();
  }
}

async function updateProfile(method: 'POST' | 'PATCH' | 'DELETE', input: ConnectorSetup) {
  const response = await fetch('/api/connectors/status', {
    method, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(method === 'POST' ? { ...input, preserveOnFailure: true } : input),
  });
  const data = await response.json().catch(() => null);
  if (response.ok || data?.connector) notifyChange();
  if (!response.ok || !data?.ok) throw new Error(data?.error || 'Could not update this connection.');
  return data.connector as ConnectorProfile | undefined;
}

export const saveConnectorProfile = (input: ConnectorSetup) => updateProfile('POST', input);
export const verifyConnectorProfile = (id: string) => updateProfile('PATCH', { id });
export const disconnectConnectorProfile = (id: string) => updateProfile('DELETE', { id });

export function useConnectorProfiles(enabled = true) {
  const [catalog, setCatalog] = useState<Catalog>(completeCatalog);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    void fetch('/api/connectors/status', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Could not read saved connections.');
      return response.json() as Promise<Catalog>;
    }).then(value => {
      if (controller.signal.aborted) return;
      setCatalog(value);
      setError('');
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not read saved connections.');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [enabled, revision]);
  useEffect(() => {
    if (!enabled) return;
    const stop = subscribeConnectorProfiles(refresh);
    window.addEventListener('focus', refresh);
    return () => { stop(); window.removeEventListener('focus', refresh); };
  }, [enabled, refresh]);
  return { ...catalog, loading, error, refresh };
}
