'use client';

import { useSyncExternalStore } from 'react';

const silent = { liveMicVolume: 0, liveModelVolume: 0 as number | number[] };
const readSilent = () => silent;
const ignore = () => () => {};

/** One meter per window. Samples are presentation state and do not belong
 * to the chat ledger or the page's React state. */
export class LiveVolumeStore {
  private snapshot = silent;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  read = () => this.snapshot;

  setMic = (liveMicVolume: number) => {
    if (this.snapshot.liveMicVolume === liveMicVolume) return;
    this.snapshot = { ...this.snapshot, liveMicVolume };
    this.listeners.forEach(listener => listener());
  };

  setModel = (liveModelVolume: number | number[]) => {
    const prior = this.snapshot.liveModelVolume;
    if (prior === liveModelVolume || (Array.isArray(prior) && Array.isArray(liveModelVolume) &&
      prior.length === liveModelVolume.length && prior.every((value, index) => value === liveModelVolume[index]))) return;
    this.snapshot = { ...this.snapshot, liveModelVolume };
    this.listeners.forEach(listener => listener());
  };
}

export function useLiveVolumes(store?: LiveVolumeStore) {
  return useSyncExternalStore(store?.subscribe ?? ignore, store?.read ?? readSilent, readSilent);
}
