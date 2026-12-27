'use client';

import { useEffect } from 'react';
import { watchChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { requestAntigravity, watchAntigravity } from '../../lib/antigravity-client';
import { requestNativeProvider, watchNativeProviders } from '../../lib/native-provider-client';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';
import { watchSavedModelCatalog } from '../../lib/model-catalog-client';

export function SubscriptionBridge() {
  useEffect(watchSavedModelCatalog, []);
  useEffect(watchChatGptSubscription, []);
  useEffect(watchAntigravity, []);
  useEffect(watchNativeProviders, []);
  useEffect(() => {
    // An outstanding watch may have started while minimized or offline. A
    // revision-free read returns immediately and wakes due account discovery.
    const wake = () => {
      if (!isAppVisible() || navigator.onLine === false) return;
      void requestNativeProvider({ action: 'watch' }).catch(() => undefined);
      void requestAntigravity('watch').catch(() => undefined);
    };
    const unsubscribe = subscribeAppVisibility(wake);
    window.addEventListener('online', wake);
    return () => {
      unsubscribe();
      window.removeEventListener('online', wake);
    };
  }, []);
  return null;
}
