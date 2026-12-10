'use client';

import React from 'react';
import { ExternalLink, Globe, Server, Square, Terminal, Bot } from 'lucide-react';
import type { DiscoveredLocalServer } from '../../lib/preview/contracts';
import type { BrowserHistoryItem } from '../../lib/browser-history';

interface PreviewEmptyStateProps {
  ready: boolean;
  error?: string;
  servers: DiscoveredLocalServer[];
  history: BrowserHistoryItem[];
  onOpenUrl: (url: string) => void;
  onStopServer?: (server: DiscoveredLocalServer) => void;
  onRetry?: () => void;
}

/**
 * Shared empty & launch surface for WorkspaceBrowser tabs:
 * shows running local dev servers (attributed by Agent / Terminal / Local) and recent URLs.
 */
export function PreviewEmptyState({
  ready,
  error,
  servers,
  history,
  onOpenUrl,
  onStopServer,
  onRetry,
}: PreviewEmptyStateProps) {
  if (error) {
    return (
      <div className="eterx-workspace-empty" role="alert">
        <Globe size={30} />
        <h3>Unable to open this page</h3>
        <p>{error}</p>
        {onRetry && <button type="button" onClick={onRetry}>Try again</button>}
      </div>
    );
  }

  return (
    <div className="eterx-preview-empty-hub">
      <div className="eterx-preview-empty-hero">
        <Globe size={32} strokeWidth={1.5} />
        <h3>{ready ? 'Open a page' : 'Starting browser…'}</h3>
      </div>

      {servers.length > 0 && (
        <section className="eterx-preview-section">
          <div className="eterx-preview-section-header">
            <Server size={13} />
            <span>Local servers</span>
          </div>
          <div className="eterx-preview-server-grid">
            {servers.map((srv) => (
              <div key={`${srv.host}:${srv.port}`} className="eterx-preview-server-card">
                <button
                  type="button"
                  className="eterx-preview-server-open"
                  onClick={event => {
                    if (event.metaKey || event.ctrlKey) window.open(srv.url, '_blank', 'noopener,noreferrer');
                    else onOpenUrl(srv.url);
                  }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="eterx-port-pill">:{srv.port}</span>
                    <span className="truncate font-medium text-xs">
                      {srv.title || srv.processName}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] opacity-65">
                    {srv.attribution === 'agent' ? (
                      <><Bot size={11} /> <span>Agent</span></>
                    ) : srv.attribution === 'terminal' ? (
                      <><Terminal size={11} /> <span>Terminal</span></>
                    ) : (
                      <span>Local</span>
                    )}
                    <span>•</span>
                    <span className="truncate">{srv.url}</span>
                    <ExternalLink size={11} className="ml-auto shrink-0" />
                  </div>
                </button>
                {onStopServer && srv.canStop && (
                  <button
                    type="button"
                    className="eterx-preview-server-stop"
                    title={`Stop server on port ${srv.port}`}
                    aria-label={`Stop server on port ${srv.port}`}
                    onClick={() => onStopServer(srv)}
                  >
                    <Square size={11} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {history.length > 0 && (
        <section className="eterx-preview-section">
          <div className="eterx-preview-section-header">
            <Globe size={13} />
            <span>Recent pages</span>
          </div>
          <div className="eterx-preview-recents-list">
            {history.slice(0, 6).map((item) => (
              <button
                key={item.url}
                type="button"
                className="eterx-preview-recent-item"
                onClick={() => onOpenUrl(item.url)}
              >
                <span className="truncate font-medium">{item.title || item.url}</span>
                <span className="truncate opacity-55 text-[11px]">{item.url}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
