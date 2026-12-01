'use client';

import { nanoid } from 'nanoid';
import { useMemo, useSyncExternalStore } from 'react';
import { parseModelEntryKey } from './agent/model-selector-store';
import { appStorage, subscribeAppStorageKeys } from './client-storage';

const FAVORITE_PREFIX = 'eterx_model_favorite:';

function subscribeFavorites(onChange: () => void) {
  return subscribeAppStorageKeys(key => key.startsWith(FAVORITE_PREFIX), onChange);
}

function favoriteSnapshot() {
  const selections = appStorage.entries(FAVORITE_PREFIX).map(([, selection]) => selection);
  return JSON.stringify(selections);
}

export function useModelFavorites(): ReadonlySet<string> {
  const snapshot = useSyncExternalStore(subscribeFavorites, favoriteSnapshot, () => '[]');
  return useMemo(() => new Set<string>(JSON.parse(snapshot)), [snapshot]);
}

export function setModelFavorite(selection: string, favorite: boolean) {
  const matches = appStorage.entries(FAVORITE_PREFIX).filter(([, saved]) => saved === selection);
  if (favorite) {
    // Keep independent additions in separate preferences, with length-bounded keys.
    if (matches.length === 0 && parseModelEntryKey(selection)) appStorage.setItem(FAVORITE_PREFIX + nanoid(), selection);
  } else {
    for (const [key] of matches) appStorage.removeItem(key);
  }
}
