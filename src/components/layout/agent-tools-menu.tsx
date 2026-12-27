'use client';

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as RadixTooltip from '@radix-ui/react-tooltip';
import { motion, useReducedMotion } from 'framer-motion';
import { Check, Loader2, RotateCcw, Search, X } from 'lucide-react';
import {
  AGENT_TOOL_DISPLAY_COPY,
  BUILTIN_AGENT_MODES,
  formatToolDisplayLabel,
  type AgentToolSettingsResponse,
  type BuiltinAgentId,
} from '../../lib/agent/builtin-agent-settings';
import { requestJson } from '../../lib/request-json';
import { resolveToolTraceIcon } from '../chat/tool-trace-icons';
import { useScrollFades } from '../ui/scroll-fades';
import styles from './agent-tools-menu.module.css';

const CHANNEL_NAME = 'eterx-agent-tools';
const VIEWPORT_MARGIN = 12;
const SIDE_GAP = 8;

let cachedCatalog: AgentToolSettingsResponse | null = null;
let inflightCatalog: Promise<AgentToolSettingsResponse> | null = null;

async function fetchAgentToolsCatalog(): Promise<AgentToolSettingsResponse> {
  if (inflightCatalog) return inflightCatalog;
  inflightCatalog = requestJson('/api/settings/agents', { cache: 'no-store' })
    .then(async response => {
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error || 'Could not load tools.');
      cachedCatalog = body;
      return body as AgentToolSettingsResponse;
    })
    .finally(() => {
      inflightCatalog = null;
    });
  return inflightCatalog;
}

export function prefetchAgentTools() {
  if (typeof window === 'undefined') return;
  void fetchAgentToolsCatalog().catch(() => {});
}

type MenuCatalog = {
  tools: AgentToolSettingsResponse['tools'];
  defaults: Record<string, string[]>;
  settings: Record<string, Record<string, boolean> | undefined>;
};
export type AgentToolsAnchor = {
  agent: BuiltinAgentId | 'custom';
  customId?: string;
  customName?: string;
  rect: { left: number; right: number; top: number; bottom: number };
};

type AgentToolsContextMenuProps = {
  anchor: AgentToolsAnchor;
  menuRef: React.RefObject<HTMLDivElement | null>;
  onClose: (restoreFocus?: boolean) => void;
};

export function AgentToolsContextMenu({ anchor, menuRef, onClose }: AgentToolsContextMenuProps) {
  const { agent, rect, customId } = anchor;
  const endpoint = customId ? '/api/settings/agents?custom=' + encodeURIComponent(customId) : '/api/settings/agents';
  const reduceMotion = useReducedMotion();
  const titleId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const localMenuRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const writeChainRef = useRef(Promise.resolve());
  const outstandingRef = useRef(0);
  const loadVersionRef = useRef(0);
  const dataRef = useRef<MenuCatalog | null>(customId ? null : cachedCatalog);
  const channelRef = useRef<BroadcastChannel | null>(null);

  const [data, setData] = useState<MenuCatalog | null>(customId ? null : cachedCatalog);
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(0);
  const [error, setError] = useState('');
  const [placement, setPlacement] = useState<{
    left: number;
    top: number;
    maxHeight: number;
    side: 'right' | 'left';
  }>(() => ({
    left: rect.right + SIDE_GAP,
    top: rect.top,
    maxHeight: 320,
    side: 'right',
  }));

  useScrollFades(scrollViewportRef, scrollContentRef);

  const setCombinedRef = useCallback(
    (node: HTMLDivElement | null) => {
      localMenuRef.current = node;
      menuRef.current = node;
    },
    [menuRef],
  );

  const install = useCallback((value: MenuCatalog) => {
    if (!customId) cachedCatalog = value as AgentToolSettingsResponse;
    dataRef.current = value;
    if (mountedRef.current) setData(value);
  }, [customId]);

  const load = useCallback(async () => {
    const version = ++loadVersionRef.current;
    try {
      const body = customId ? await requestJson(endpoint, { cache: 'no-store' }).then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not load custom tools.');
        return result;
      }) : await fetchAgentToolsCatalog();
      if (mountedRef.current && version === loadVersionRef.current && outstandingRef.current === 0) {
        install(body);
        setError('');
      }
    } catch (cause) {
      if (mountedRef.current && version === loadVersionRef.current && outstandingRef.current === 0) {
        setError(cause instanceof Error ? cause.message : 'Could not load tools.');
      }
    }
  }, [customId, endpoint, install]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    const refresh = () => {
      if (outstandingRef.current === 0) void load();
    };
    window.addEventListener('focus', refresh);
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = refresh;
      channelRef.current = channel;
    }
    return () => {
      mountedRef.current = false;
      window.removeEventListener('focus', refresh);
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [load]);

  useEffect(() => {
    setQuery('');
    setError('');
    if (scrollViewportRef.current) scrollViewportRef.current.scrollTop = 0;
  }, [agent]);

  const isChat = agent === 'chat';
  const mode = agent === 'custom' ? { label: anchor.customName || 'Custom agent' } : BUILTIN_AGENT_MODES.find(entry => entry.id === agent)!;

  const supportedTools = useMemo(() => {
    if (!data) return [];
    return data.tools
      .filter(tool => (isChat ? tool.name === 'web_search' : true))
      .map(tool => {
        const curated = AGENT_TOOL_DISPLAY_COPY[tool.name];
        const label = formatToolDisplayLabel(tool.name, tool.label);
        const description = curated?.description || tool.description;
        return { ...tool, label, description };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [data, isChat]);

  const showSearch = supportedTools.length > 6;

  const isEnabled = useCallback(
    (name: string) => {
      if (!data) return false;
      return data.settings[agent]?.[name] ?? data.defaults[agent].includes(name);
    },
    [agent, data],
  );

  const normalizedQuery = query.trim().toLowerCase();
  const visibleTools = useMemo(() => {
    if (!normalizedQuery) return supportedTools;
    return supportedTools.filter(tool =>
      `${tool.label} ${tool.name} ${tool.description}`.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, supportedTools]);

  const enabledTools = useMemo(
    () => visibleTools.filter(tool => isEnabled(tool.name)),
    [isEnabled, visibleTools],
  );
  const disabledTools = useMemo(
    () => visibleTools.filter(tool => !isEnabled(tool.name)),
    [isEnabled, visibleTools],
  );

  const activeCount = useMemo(
    () => supportedTools.filter(tool => isEnabled(tool.name)).length,
    [isEnabled, supportedTools],
  );
  const customized = !customId && Boolean(data && Object.keys(data.settings[agent] || {}).length > 0);

  const save = useCallback(
    (change: { tool?: string; enabled?: boolean; reset?: boolean }) => {
      const current = dataRef.current;
      if (!current) return;
      loadVersionRef.current += 1;
      const next: MenuCatalog = {
        ...current,
        settings: {
          ...current.settings,
          [agent]: change.reset
            ? {}
            : {
                ...current.settings[agent],
                [change.tool!]: change.enabled!,
              },
        },
      };
      install(next);
      outstandingRef.current += 1;
      setPending(outstandingRef.current);
      setError('');

      writeChainRef.current = writeChainRef.current.then(async () => {
        try {
          const response = await requestJson('/api/settings/agents', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ agent, customId, ...change }),
          });
          const body = await response.json();
          if (!response.ok) throw new Error(body?.error || 'Could not save.');
          if (outstandingRef.current === 1) install(body);
          channelRef.current?.postMessage({ changed: true });
        } catch (cause) {
          if (mountedRef.current) setError(cause instanceof Error ? cause.message : 'Could not save.');
          if (outstandingRef.current === 1) {
            try {
              const response = await requestJson(endpoint, { cache: 'no-store' });
              if (response.ok) {
                const saved = await response.json();
                if (outstandingRef.current === 1) install(saved);
              }
            } catch {
              // Keep the error visible with an explicit retry action.
            }
          }
        } finally {
          outstandingRef.current -= 1;
          if (mountedRef.current) setPending(outstandingRef.current);
        }
      });
    },
    [agent, customId, endpoint, install],
  );

  // Position cleanly beside the right-clicked agent row, flipping left if needed.
  useLayoutEffect(() => {
    const menu = localMenuRef.current;
    if (!menu) return;

    const updatePosition = () => {
      const viewportWidth = window.visualViewport?.width ?? document.documentElement.clientWidth;
      const viewportHeight = window.visualViewport?.height ?? document.documentElement.clientHeight;
      const offsetLeft = window.visualViewport?.offsetLeft ?? 0;
      const offsetTop = window.visualViewport?.offsetTop ?? 0;

      const width = menu.offsetWidth || (isChat ? 228 : 256);
      const maxHeight = Math.max(168, Math.min(356, viewportHeight - VIEWPORT_MARGIN * 2));
      const measuredHeight = Math.min(menu.scrollHeight || 0, maxHeight);

      const minLeft = offsetLeft + VIEWPORT_MARGIN;
      const maxLeft = offsetLeft + viewportWidth - VIEWPORT_MARGIN - width;
      const minTop = offsetTop + VIEWPORT_MARGIN;
      const maxTop = Math.max(minTop, offsetTop + viewportHeight - VIEWPORT_MARGIN - measuredHeight);

      const fitsRight = rect.right + SIDE_GAP + width <= offsetLeft + viewportWidth - VIEWPORT_MARGIN;
      const fitsLeft = rect.left - SIDE_GAP - width >= minLeft;
      const side: 'right' | 'left' = fitsRight || !fitsLeft ? 'right' : 'left';
      const rawLeft = side === 'right' ? rect.right + SIDE_GAP : rect.left - SIDE_GAP - width;
      const left = Math.max(minLeft, Math.min(rawLeft, maxLeft));
      const top = Math.max(minTop, Math.min(rect.top - 6, maxTop));

      setPlacement(prev =>
        prev.left === left && prev.top === top && prev.maxHeight === maxHeight && prev.side === side
          ? prev
          : { left, top, maxHeight, side },
      );
    };

    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    observer.observe(menu);
    window.addEventListener('resize', updatePosition);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updatePosition);
    };
  }, [agent, isChat, rect, data, showSearch, visibleTools.length, error]);

  // Autofocus search (when shown) or first tool row after mount/switch.
  const hasData = Boolean(data);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
      } else {
        localMenuRef.current?.querySelector<HTMLButtonElement>('[role="checkbox"]')?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [agent, showSearch, hasData]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (event.target === searchInputRef.current && query) {
        setQuery('');
        return;
      }
      onClose(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = Array.from(localMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="checkbox"]') ?? []);
    if (!rows.length) return;
    const active = document.activeElement;
    if (active === searchInputRef.current) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        rows[0]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        rows[rows.length - 1]?.focus();
      }
      return;
    }
    const index = rows.indexOf(active as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'Home') {
      rows[0]?.focus();
    } else if (event.key === 'End') {
      rows[rows.length - 1]?.focus();
    } else if (event.key === 'ArrowDown') {
      rows[(index + 1) % rows.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      if (index === 0 && showSearch && searchInputRef.current) {
        searchInputRef.current.focus();
      } else {
        rows[(index - 1 + rows.length) % rows.length]?.focus();
      }
    }
  };

  const renderToolRow = (tool: AgentToolSettingsResponse['tools'][number], checked: boolean) => {
    const Icon = resolveToolTraceIcon({ toolName: tool.name });
    return (
      <RadixTooltip.Root key={tool.name}>
        <RadixTooltip.Trigger asChild>
          <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            className={styles.row}
            onClick={() => save({ tool: tool.name, enabled: !checked })}
          >
            <span className={styles.rowIcon} aria-hidden="true">
              {Icon && <Icon size={14} strokeWidth={1.85} />}
            </span>
            <span className={styles.rowLabel}>{tool.label}</span>
            <span className={`${styles.check} ${checked ? styles.checkEnabled : ''}`} aria-hidden="true">
              {checked && <Check className={styles.checkIcon} size={10} strokeWidth={3} />}
            </span>
          </button>
        </RadixTooltip.Trigger>
        {tool.description && (
          <RadixTooltip.Portal>
            <RadixTooltip.Content
              className={`eterx-agent-tools-tooltip ${styles.tooltip}`}
              side={placement.side === 'right' ? 'right' : 'left'}
              sideOffset={10}
              collisionPadding={12}
              hideWhenDetached
            >
              <strong>{tool.label}</strong>
              <span>{tool.description}</span>
            </RadixTooltip.Content>
          </RadixTooltip.Portal>
        )}
      </RadixTooltip.Root>
    );
  };

  if (typeof document === 'undefined') return null;

  const slideOffset = placement.side === 'right' ? -4 : 4;
  const showSectionHeaders = supportedTools.length > 1 && visibleTools.length > 0;

  return createPortal(
    <div className="eterx-composer-shell eterx-composer-menu-portal">
      <RadixTooltip.Provider delayDuration={380} skipDelayDuration={120} disableHoverableContent>
        <motion.div
          ref={setCombinedRef}
          role="dialog"
          aria-labelledby={titleId}
          data-agent-tools-menu={agent}
          className={`eterx-frosted-overlay ${styles.menu} ${isChat ? styles.menuCompact : ''}`}
          style={{
            left: placement.left,
            top: placement.top,
            maxHeight: placement.maxHeight,
          }}
          initial={reduceMotion ? false : { opacity: 0, x: slideOffset, scale: 0.985 }}
          animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, x: slideOffset, scale: 0.985 }}
          transition={{ duration: reduceMotion ? 0 : 0.13, ease: 'easeOut' }}
          onContextMenu={event => event.preventDefault()}
          onKeyDown={handleKeyDown}
        >
          <div className={`${styles.header} ${showSearch ? styles.headerWithSearch : ''}`}>
            <div className={styles.titleGroup}>
              <span id={titleId} className={styles.title}>
                {mode.label}
              </span>
              <span className={styles.titleHint}>Tools</span>
            </div>
            <div className={styles.headerActions}>
              {customized && (
                <RadixTooltip.Root>
                  <RadixTooltip.Trigger asChild>
                    <button
                      type="button"
                      disabled={pending > 0}
                      aria-label={`Restore default tools for ${mode.label}`}
                      className={styles.resetButton}
                      onClick={() => save({ reset: true })}
                    >
                      <RotateCcw size={12} strokeWidth={1.9} />
                    </button>
                  </RadixTooltip.Trigger>
                  <RadixTooltip.Portal>
                    <RadixTooltip.Content
                      className={`eterx-agent-tools-tooltip ${styles.tooltip}`}
                      side="top"
                      sideOffset={8}
                      collisionPadding={12}
                    >
                      <span>Restore defaults</span>
                    </RadixTooltip.Content>
                  </RadixTooltip.Portal>
                </RadixTooltip.Root>
              )}
              <span
                className={styles.countBadge}
                aria-label={`${activeCount} of ${supportedTools.length} tools active`}
              >
                {data ? `${activeCount}/${supportedTools.length}` : '—'}
              </span>
            </div>
          </div>

          {showSearch && (
            <label className={styles.searchWrap}>
              <Search className={styles.searchIcon} strokeWidth={1.9} aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={event => {
                  setQuery(event.target.value);
                  if (scrollViewportRef.current) scrollViewportRef.current.scrollTop = 0;
                }}
                placeholder="Search tools…"
                aria-label={`Search ${mode.label} tools`}
                autoComplete="off"
                spellCheck={false}
                className={styles.searchInput}
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear search"
                  className={styles.clearButton}
                  onClick={() => {
                    setQuery('');
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <X size={11.5} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
            </label>
          )}

          <div ref={scrollViewportRef} className={styles.scrollViewport}>
            <div ref={scrollContentRef} className={styles.listContent}>
              {!data ? (
                error ? (
                  <div className={styles.status} role="alert">
                    <span>{error}</span>
                  </div>
                ) : (
                  <div className={styles.status} role="status">
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                    <span>Loading tools…</span>
                  </div>
                )
              ) : visibleTools.length === 0 ? (
                <div className={styles.empty}>No tools found</div>
              ) : showSectionHeaders ? (
                <>
                  {enabledTools.length > 0 && (
                    <div className={styles.section} role="group" aria-label="Active tools">
                      <div className={styles.sectionLabel}>
                        <span className={styles.sectionDot} aria-hidden="true" />
                        <span>Active</span>
                        <span className={styles.sectionCount}>{enabledTools.length}</span>
                      </div>
                      {enabledTools.map(tool => renderToolRow(tool, true))}
                    </div>
                  )}
                  {disabledTools.length > 0 && (
                    <div className={styles.section} role="group" aria-label="Available tools">
                      <div className={styles.sectionLabel}>
                        <span className={`${styles.sectionDot} ${styles.sectionDotMuted}`} aria-hidden="true" />
                        <span>Available</span>
                        <span className={styles.sectionCount}>{disabledTools.length}</span>
                      </div>
                      {disabledTools.map(tool => renderToolRow(tool, false))}
                    </div>
                  )}
                </>
              ) : (
                visibleTools.map(tool => renderToolRow(tool, isEnabled(tool.name)))
              )}
            </div>
          </div>

          {customId && data && <div className={styles.footnote}>Optional tools for new runs. Required tools stay enabled.</div>}
          {isChat && data && (
            <div className={styles.footnote}>Direct chat supports web search only.</div>
          )}

          {error && (
            <div className={styles.errorBar} role="alert">
              <span className={styles.errorText}>{error}</span>
              <button type="button" className={styles.retryButton} onClick={() => void load()}>
                Retry
              </button>
            </div>
          )}
        </motion.div>
      </RadixTooltip.Provider>
    </div>,
    document.body,
  );
}
