'use client';

import { useEffect, useState } from 'react';
import { ServerBrowserSurface } from '../../components/chat/server-browser-surface';
import type { PreviewEvent, PreviewSessionSnapshot } from '../../lib/preview/contracts';

export function PreviewWindow({ chatId, previewId }: { chatId: string; previewId: string }) {
  const [session, setSession] = useState<PreviewSessionSnapshot>();
  const [closed, setClosed] = useState(!chatId || !previewId);
  useEffect(() => {
    if (!chatId || !previewId) return;
    const source = new EventSource('/api/preview/events?' + new URLSearchParams({ chatId }));
    source.onmessage = message => {
      try {
        const event = JSON.parse(message.data) as PreviewEvent;
        if (event.type === 'snapshot') {
          const tab = event.sessions.find(item => item.id === previewId && item.runtime === 'server');
          setSession(tab);
          setClosed(!tab);
        } else if (event.type === 'closed' && event.sessionId === previewId) {
          setSession(undefined);
          setClosed(true);
          source.close();
        } else if ('session' in event && event.session.id === previewId) setSession(event.session);
      } catch {}
    };
    source.onerror = () => setClosed(true);
    return () => source.close();
  }, [chatId, previewId]);
  return <main className="eterx-preview-window">
    {session ? <ServerBrowserSurface previewId={session.id} viewport={session.viewport}
      control={session.control} pointer={session.lastPointer} compact />
      : <p role="status">{closed ? 'The preview tab is unavailable.' : 'Connecting preview'}</p>}
  </main>;
}
