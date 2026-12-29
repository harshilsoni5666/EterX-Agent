'use client';

import { useEffect, useState, type CSSProperties } from 'react';

export type SettingsDesktopPlatform = 'windows' | 'macos' | 'linux' | 'web';

export interface SettingsNativeChrome {
  platform: SettingsDesktopPlatform;
  isNative: boolean;
  titlebarHeight: number;
  controlsStart: number;
  controlsEnd: number;
  hasOverlayClose: boolean;
  style: CSSProperties;
}

interface WindowControlsOverlayLike {
  visible?: boolean;
  getTitlebarAreaRect?: () => DOMRect;
  addEventListener?: (type: 'geometrychange', listener: () => void) => void;
  removeEventListener?: (type: 'geometrychange', listener: () => void) => void;
}

function readDesktopPlatform(): SettingsDesktopPlatform {
  if (typeof window === 'undefined') return 'web';
  const raw = (window as Window & { electronAPI?: { platform?: string } }).electronAPI?.platform;
  if (raw === 'windows' || raw === 'win32') return 'windows';
  if (raw === 'macos' || raw === 'darwin') return 'macos';
  if (raw === 'linux') return 'linux';
  return 'web';
}

function measureNativeChrome(): Omit<SettingsNativeChrome, 'style'> {
  const platform = readDesktopPlatform();
  const isNative = platform !== 'web';
  if (!isNative || typeof window === 'undefined') {
    return {
      platform: 'web',
      isNative: false,
      titlebarHeight: 0,
      controlsStart: 0,
      controlsEnd: 0,
      hasOverlayClose: false,
    };
  }

  const isFullscreen = Boolean(document.fullscreenElement);
  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike }).windowControlsOverlay;
  const fallbackHeight = isFullscreen ? 0 : platform === 'macos' ? 38 : 36;
  const fallbackStart = isFullscreen ? 0 : platform === 'macos' ? 84 : 0;
  const fallbackEnd = isFullscreen ? 0 : platform === 'windows' ? 138 : platform === 'linux' ? 120 : 0;

  let titlebarHeight = fallbackHeight;
  let controlsStart = fallbackStart;
  let controlsEnd = fallbackEnd;

  if (overlay?.visible && typeof overlay.getTitlebarAreaRect === 'function') {
    const rect = overlay.getTitlebarAreaRect();
    if (rect.height > 0) {
      titlebarHeight = Math.max(fallbackHeight, Math.ceil(rect.bottom));
      controlsStart = Math.max(0, Math.ceil(rect.left));
      controlsEnd = Math.max(0, Math.ceil(window.innerWidth - rect.right));
    }
  }

  return {
    platform,
    isNative: true,
    titlebarHeight,
    controlsStart,
    controlsEnd,
    hasOverlayClose: platform === 'windows' || platform === 'linux',
  };
}

const SSR_CHROME: Omit<SettingsNativeChrome, 'style'> = {
  platform: 'web',
  isNative: false,
  titlebarHeight: 0,
  controlsStart: 0,
  controlsEnd: 0,
  hasOverlayClose: false,
};

export function useSettingsNativeChrome(): SettingsNativeChrome {
  const [chrome, setChrome] = useState<Omit<SettingsNativeChrome, 'style'>>(SSR_CHROME);

  useEffect(() => {
    const update = () => {
      const next = measureNativeChrome();
      setChrome(prev => (
        prev.platform === next.platform
        && prev.isNative === next.isNative
        && prev.titlebarHeight === next.titlebarHeight
        && prev.controlsStart === next.controlsStart
        && prev.controlsEnd === next.controlsEnd
        && prev.hasOverlayClose === next.hasOverlayClose
          ? prev
          : next
      ));
    };

    update();
    const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike }).windowControlsOverlay;
    overlay?.addEventListener?.('geometrychange', update);
    window.addEventListener('resize', update);
    document.addEventListener('fullscreenchange', update);
    return () => {
      overlay?.removeEventListener?.('geometrychange', update);
      window.removeEventListener('resize', update);
      document.removeEventListener('fullscreenchange', update);
    };
  }, []);

  return {
    ...chrome,
    style: {
      '--settings-titlebar-height': `${chrome.titlebarHeight}px`,
      '--settings-controls-start': `${chrome.controlsStart}px`,
      '--settings-controls-end': `${chrome.controlsEnd}px`,
    } as CSSProperties,
  };
}
