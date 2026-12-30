'use client';

import { useSyncExternalStore } from 'react';

const silent = { liveMicVolume: 0, liveModelVolume: 0 as number | number[] };
const readSilent = () => silent;
const readZero = () => 0;
const ignore = () => () => {};

function volumeChannel() {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish: () => listeners.forEach(listener => listener()),
  };
}

/** One meter per window. Samples are presentation state and do not belong
 * to the chat ledger or the page's React state. */
export class LiveVolumeStore {
  private snapshot = silent;
  private readonly mic = volumeChannel();
  private readonly model = volumeChannel();

  subscribeMic = this.mic.subscribe;
  subscribeModel = this.model.subscribe;
  subscribe = (listener: () => void) => {
    const releaseMic = this.subscribeMic(listener);
    const releaseModel = this.subscribeModel(listener);
    return () => { releaseMic(); releaseModel(); };
  };
  read = () => this.snapshot;
  readMic = () => this.snapshot.liveMicVolume;
  readModel = () => this.snapshot.liveModelVolume;

  setMic = (liveMicVolume: number) => {
    if (this.snapshot.liveMicVolume === liveMicVolume) return;
    this.snapshot = { ...this.snapshot, liveMicVolume };
    this.mic.publish();
  };

  setModel = (liveModelVolume: number | number[]) => {
    const prior = this.snapshot.liveModelVolume;
    if (prior === liveModelVolume || (Array.isArray(prior) && Array.isArray(liveModelVolume) &&
      prior.length === liveModelVolume.length && prior.every((value, index) => value === liveModelVolume[index]))) return;
    this.snapshot = { ...this.snapshot, liveModelVolume };
    this.model.publish();
  };
}

export function useLiveVolumes(store?: LiveVolumeStore) {
  return useSyncExternalStore(store?.subscribe ?? ignore, store?.read ?? readSilent, readSilent);
}

export function useLiveVolume(store: LiveVolumeStore | undefined, channel: 'mic' | 'model' | null) {
  const active = channel ? store : undefined;
  return useSyncExternalStore<number | number[]>(
    (channel === 'mic' ? active?.subscribeMic : active?.subscribeModel) ?? ignore,
    (channel === 'mic' ? active?.readMic : active?.readModel) ?? readZero,
    readZero,
  );
}
