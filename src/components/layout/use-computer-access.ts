'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ComputerTaskStatus } from '../../lib/computer-control';

type NativePanel = 'screen' | 'accessibility';
type DesktopApi = { computerTaskStatus?: (panel?: NativePanel) => Promise<ComputerTaskStatus> };
const unavailable: ComputerTaskStatus = { ready: false, message: 'Open the updated EterX desktop app on Windows, macOS or Linux.' };

/** Native readiness is independent of the model picker and its account catalogs. */
export function useComputerAccess(enabled: boolean, revision = 0) {
  const [native, setNative] = useState<ComputerTaskStatus>();
  const latest = useRef(0);
  const permissions = useCallback(async (panel?: NativePanel) => {
    const request = ++latest.current;
    const api = (window as Window & { electronAPI?: DesktopApi }).electronAPI;
    try {
      const value = await api?.computerTaskStatus?.(panel);
      if (latest.current === request) setNative(value || unavailable);
    } catch {
      if (latest.current === request) setNative(unavailable);
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const update = () => { void permissions(); };
    update();
    window.addEventListener('focus', update);
    return () => {
      latest.current++;
      window.removeEventListener('focus', update);
    };
  }, [enabled, revision, permissions]);
  return { native, permissions };
}
