'use client';

import * as Menu from '@radix-ui/react-dropdown-menu';
import { subscribeVisibleInterval } from '../../lib/app-visibility';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Check, ChevronRight, Network, Search, X } from 'lucide-react';
import { agentIdentitiesOverlap } from '../../lib/chat-feed-lifecycle';
import { formatModelName } from '../../lib/agent/model-presentation';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { isSubAgentStatusLive, normalizeSubAgentLiveActionText } from '../../lib/sub-agent-live-action';
import { ProviderIconAsset } from '../ui/provider-icon';
import { EterxLogo, SubAgentIdentityIcon } from './agent-icons';
import { normalizeLifecycleTimestamp, useLifecycleElapsedMs } from './lifecycle-clock';

type WorkspaceAgent = {
  id?: string;
  name: string;
  subAgentId?: string;
  subAgentChatId?: string;
  status?: string;
  task?: string;
  currentAction?: string;
  unreadCount?: number;
  parentAgentId?: string;
  parentAgentName?: string;
  depth?: number;
  provider?: string;
  model?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  lastActivityAt?: number;
  turnScope?: string;
  runScope?: string;
};

export type WorkspaceSubAgentsProps = {
  agents: WorkspaceAgent[];
  activeAgentId: string | null;
  assetIndexes: Record<string, number>;
  mainChatTitle: string;
  mainStatus: string;
  mainProvider?: string;
  mainModel?: string;
  mainStartedAt?: number;
  mainUpdatedAt?: number;
  available: boolean;
  onSelect: (agentId: string | null) => void;
};

type AgentPanelViewState = {
  showRunning: boolean;
  showCompleted: boolean;
};

type GroupStats = {
  ownStatus: string;
  effectiveStatus: string;
  isSelfRunning: boolean;
  isSelfCompleted: boolean;
  isSelfFailed: boolean;
  isSelfPending: boolean;
  directChildCount: number;
  descendantCount: number;
  runningDescendantCount: number;
  completedDescendantCount: number;
  failedDescendantCount: number;
  pendingDescendantCount: number;
  groupRunningCount: number;
  isGroupRunning: boolean;
  isGroupCompleted: boolean;
  isGroupFailed: boolean;
  isGroupPending: boolean;
  groupStartedAt?: number;
  groupCompletedAt?: number;
  groupDurationMs?: number;
  groupLastActivityAt?: number;
};

type TreeRow = {
  id: string;
  agent: WorkspaceAgent;
  depth: number;
  ancestorRunning: boolean[];
  childrenCount: number;
  stats: GroupStats;
  effectiveProvider?: string;
  modelLabel?: string;
};

type ContextMenuState = {
  x: number;
  y: number;
  anchor: HTMLElement | null;
};

const CUSTOM_ICON_STORAGE_KEY = 'eterx_subagent_panel_use_custom_icon';
const ROW_HEIGHT = 58;
const MAX_INDENT_DEPTH = 5;
const INDENT_STEP_PX = 16;

const RUNNING_STATUSES = new Set(['spawning', 'running', 'working', 'in_progress', 'active']);
const COMPLETED_STATUSES = new Set(['completed', 'done']);
const FAILED_STATUSES = new Set(['failed', 'error', 'blocked']);
const PENDING_STATUSES = new Set(['planned', 'queued', 'waiting', 'paused']);
const STOPPED_STATUSES = new Set(['closed', 'cancelled', 'canceled', 'stopped']);

const PROVIDER_DISPLAY_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  codex: 'Codex',
  anthropic: 'Anthropic',
  'claude-code': 'Claude Code',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  grok: 'Grok',
  'grok-build': 'Grok Build',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  groq: 'Groq',
  cerebras: 'Cerebras',
  together: 'Together',
  fireworks: 'Fireworks',
  openrouter: 'OpenRouter',
  perplexity: 'Perplexity',
  cohere: 'Cohere',
  deepinfra: 'DeepInfra',
  ollama: 'Ollama',
  ollamacloud: 'Ollama Cloud',
  lmstudio: 'LM Studio',
  vllm: 'vLLM',
  llamacpp: 'llama.cpp',
  cloudflare: 'Cloudflare',
  nvidia: 'NVIDIA',
  qwen: 'Qwen',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  zai: 'ZAI',
  stepfun: 'StepFun',
  opencode: 'OpenCode',
  upstage: 'Upstage',
};

// Persist icon preference in durable app storage (default ON).
const subscribeCustomIcon = (notify: () => void) =>
  subscribeAppStorageKeys([CUSTOM_ICON_STORAGE_KEY], notify);
const readCustomIconSnapshot = () => appStorage.getItem(CUSTOM_ICON_STORAGE_KEY) !== 'false';
const setUseCustomIconPreference = (value: boolean) => {
  appStorage.setItem(CUSTOM_ICON_STORAGE_KEY, value ? 'true' : 'false');
};

// Keep filter toggles default OFF on fresh launch, shared across tab switches in-session.
let viewFilterState: AgentPanelViewState = { showRunning: false, showCompleted: false };
const viewFilterListeners = new Set<() => void>();
const subscribeViewFilters = (notify: () => void) => {
  viewFilterListeners.add(notify);
  return () => { viewFilterListeners.delete(notify); };
};
const getViewFilterSnapshot = () => viewFilterState;
const SERVER_VIEW_FILTER_SNAPSHOT: AgentPanelViewState = { showRunning: false, showCompleted: false };
const updateViewFilters = (patch: Partial<AgentPanelViewState>) => {
  viewFilterState = { ...viewFilterState, ...patch };
  viewFilterListeners.forEach(listener => listener());
};

const normalizeStatus = (value: unknown) => String(value || 'idle').trim().toLowerCase() || 'idle';
const isRunning = (status: string) => RUNNING_STATUSES.has(status);
const isCompleted = (status: string) => COMPLETED_STATUSES.has(status);
const isFailed = (status: string) => FAILED_STATUSES.has(status);
const isPending = (status: string) => PENDING_STATUSES.has(status);
const isStopped = (status: string) => STOPPED_STATUSES.has(status);

const statusBucket = (status: string): 'running' | 'completed' | 'failed' | 'waiting' | 'stopped' | 'idle' => {
  if (isRunning(status)) return 'running';
  if (isCompleted(status)) return 'completed';
  if (isFailed(status)) return 'failed';
  if (isPending(status)) return 'waiting';
  if (isStopped(status)) return 'stopped';
  return 'idle';
};

const statusLabel = (status: string) => {
  if (status === 'planned' || status === 'queued') return 'Queued';
  if (status === 'waiting') return 'Joining children';
  if (status === 'blocked') return 'Blocked';
  if (status === 'spawning') return 'Starting';
  if (isRunning(status)) return 'Running';
  if (isCompleted(status)) return 'Completed';
  if (isFailed(status)) return 'Failed';
  if (status === 'paused') return 'Paused';
  if (isStopped(status)) return 'Stopped';
  return 'Ready';
};

const formatProviderLabel = (provider?: string): string | undefined => {
  const clean = String(provider || '').trim().toLowerCase();
  if (!clean) return undefined;
  return PROVIDER_DISPLAY_LABELS[clean] || clean.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
};

const resolveAgentModelLabel = (model?: string, provider?: string): string | undefined => {
  const cleanModel = String(model || '').trim();
  if (cleanModel) return formatModelName(cleanModel);
  return formatProviderLabel(provider);
};

const formatCompactDuration = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24 && remMinutes > 0) return `${totalHours}h ${String(remMinutes).padStart(2, '0')}m`;
  return `${totalHours}h`;
};

const formatRelativeAge = (timestamp: unknown, now: number): string => {
  const normalized = normalizeLifecycleTimestamp(timestamp);
  if (normalized === null || !now) return '';
  const diffSeconds = Math.max(0, Math.floor((now - normalized) / 1000));
  if (diffSeconds < 60) return 'now';
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
  return `${Math.floor(diffDays / 365)}y`;
};

const getRawIdentitySuffix = (value?: string): string => {
  const clean = String(value || '').trim();
  if (!clean) return '';
  const parts = clean.split('::sub-agent::');
  return parts[parts.length - 1]?.trim() || clean;
};

const getAgentIdentity = (agent: WorkspaceAgent): string =>
  agent.subAgentId || agent.id || agent.subAgentChatId || agent.name;

/** Resolve the clean live activity subtitle for a sub-agent row, or undefined when idle. */
export function resolveSubAgentRowLiveDetail(agent: Pick<WorkspaceAgent, 'status' | 'currentAction'>): string | undefined {
  const status = normalizeStatus(agent?.status);
  if (!isSubAgentStatusLive(status)) return undefined;
  return normalizeSubAgentLiveActionText(agent?.currentAction);
}

const AvatarWithStatus = memo(function AvatarWithStatus({
  icon,
  bucket,
  dotTitle,
  isProviderFrame = false,
}: {
  icon: ReactNode;
  bucket: ReturnType<typeof statusBucket>;
  dotTitle: string;
  isProviderFrame?: boolean;
}) {
  return (
    <span className="eterx-workspace-agent-avatar-wrap" aria-hidden="true">
      <span
        className={`eterx-workspace-agent-avatar${isProviderFrame ? ' is-provider' : ''}`}
      >
        {icon}
      </span>
      <span
        className="eterx-workspace-agent-dot"
        data-state={bucket}
        title={dotTitle}
      />
    </span>
  );
});

const SubAgentIconContent = memo(function SubAgentIconContent({
  name,
  assetIndex,
  provider,
  useCustomIcon,
}: {
  name: string;
  assetIndex?: number;
  provider?: string;
  useCustomIcon: boolean;
}) {
  if (useCustomIcon) {
    return <SubAgentIdentityIcon name={name} size={30} assetIndex={assetIndex} />;
  }
  return <ProviderIconAsset provider={String(provider || 'custom').trim().toLowerCase()} className="h-[17px] w-[17px]" />;
});

export const AgentRow = memo(function AgentRow({
  name,
  detail,
  metaLabel,
  live = false,
  status,
  selected,
  icon,
  isProviderFrame = false,
  unreadCount = 0,
  elapsedText,
  ageText,
  groupCount = 0,
  groupRunningCount = 0,
  failedDescendantCount = 0,
  isGroupLeader = false,
  mainVariant = false,
  lifecycleKey,
  startedAt,
  endedAt,
  durationMs,
  onSelect,
}: {
  name: string;
  detail?: string;
  metaLabel?: string;
  live?: boolean;
  status: string;
  selected: boolean;
  icon: ReactNode;
  isProviderFrame?: boolean;
  unreadCount?: number;
  elapsedText?: string;
  ageText?: string;
  groupCount?: number;
  groupRunningCount?: number;
  failedDescendantCount?: number;
  isGroupLeader?: boolean;
  mainVariant?: boolean;
  lifecycleKey?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  onSelect: () => void;
}) {
  const bucket = statusBucket(status);
  const label = isGroupLeader && bucket === 'running' && groupRunningCount > 0
    ? `Group running (${groupRunningCount} active)`
    : statusLabel(status);

  // Only actively running rows subscribe to the shared 1s clock; settled rows cost zero timers.
  const measuredMs = useLifecycleElapsedMs({
    active: bucket === 'running' && elapsedText === undefined,
    startedAt,
    endedAt,
    durationMs: bucket === 'running' ? undefined : durationMs,
    lifecycleKey: lifecycleKey || name,
    allowLiveFallback: false,
  });
  const displayElapsed = elapsedText !== undefined ? elapsedText : formatCompactDuration(measuredMs);

  const showSeparator = Boolean(metaLabel && detail);
  const ariaParts = [
    name,
    label,
    metaLabel || '',
    detail || '',
    isGroupLeader ? `${groupCount} group members` : '',
    failedDescendantCount > 0 ? `${failedDescendantCount} failed in group` : '',
    displayElapsed,
    selected ? 'viewing' : '',
    unreadCount > 0 ? `${unreadCount} unread messages` : '',
  ].filter(Boolean);

  return (
    <button
      type="button"
      className={`eterx-workspace-agent-row${mainVariant ? ' is-main' : ''}${isGroupLeader ? ' is-group-leader' : ''}`}
      data-status-bucket={bucket}
      aria-current={selected ? 'true' : undefined}
      aria-label={ariaParts.join(', ')}
      onClick={onSelect}
    >
      <AvatarWithStatus
        icon={icon}
        bucket={bucket}
        dotTitle={label}
        isProviderFrame={isProviderFrame}
      />
      <span className="eterx-workspace-agent-copy">
        <span className="eterx-workspace-agent-topline">
          <span className="eterx-workspace-agent-name">
            <strong title={name}>{name}</strong>
            {isGroupLeader && (
              <span
                className={`eterx-workspace-agent-group-pill${bucket === 'running' ? ' is-running' : ''}`}
                title={
                  bucket === 'running'
                    ? `${groupRunningCount} running in group (${groupCount} total members)`
                    : failedDescendantCount > 0
                      ? `${groupCount} members · ${failedDescendantCount} failed`
                      : `${groupCount} group ${groupCount === 1 ? 'member' : 'members'}`
                }
              >
                {bucket === 'running' ? `${groupRunningCount}/${groupCount + 1}` : groupCount}
              </span>
            )}
            {selected && <span className="eterx-workspace-agent-viewing">Viewing</span>}
          </span>
          <span className="eterx-workspace-agent-right-top">
            {unreadCount > 0 && (
              <span className="eterx-workspace-agent-unread" aria-hidden="true">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
            {displayElapsed && (
              <span className={`eterx-workspace-agent-time${bucket === 'running' ? ' is-live' : ''}`}>
                {displayElapsed}
              </span>
            )}
          </span>
        </span>

        {(metaLabel || detail || ageText) && (
          <span className="eterx-workspace-agent-bottomline">
            <span className="eterx-workspace-agent-subtitle">
              {metaLabel && (
                <span className="eterx-workspace-agent-model" title={metaLabel}>
                  {metaLabel}
                </span>
              )}
              {showSeparator && <span className="eterx-workspace-agent-dot-sep" aria-hidden="true">·</span>}
              {detail && (
                <span
                  className={live ? 'eterx-workspace-agent-detail eterx-workspace-agent-detail-live' : 'eterx-workspace-agent-detail'}
                  data-state={bucket}
                  title={detail}
                >
                  {detail}
                </span>
              )}
            </span>
            {ageText && (
              <span className="eterx-workspace-agent-age" aria-hidden="true">
                {ageText}
              </span>
            )}
          </span>
        )}
      </span>
    </button>
  );
});

const VirtualAgentRowItem = memo(function VirtualAgentRowItem({
  row,
  start,
  size,
  selected,
  isCollapsed,
  isSearchActive,
  useCustomIcon,
  assetIndex,
  nowMs,
  onToggleCollapse,
  onSelect,
}: {
  row: TreeRow;
  start: number;
  size: number;
  selected: boolean;
  isCollapsed: boolean;
  isSearchActive: boolean;
  useCustomIcon: boolean;
  assetIndex?: number;
  nowMs: number;
  onToggleCollapse: (id: string) => void;
  onSelect: (identity: string) => void;
}) {
  const { agent, stats, depth, ancestorRunning, childrenCount, effectiveProvider, modelLabel } = row;
  const selectIdentity = agent.id || agent.subAgentChatId || agent.subAgentId || agent.name;
  const isGroupLeader = childrenCount > 0;
  const ownLiveAction = resolveSubAgentRowLiveDetail(agent);

  let detail: string | undefined;
  let isLiveDetail = false;

  if (stats.isGroupRunning) {
    isLiveDetail = true;
    if (ownLiveAction) {
      detail = ownLiveAction;
    } else if (stats.runningDescendantCount > 0) {
      detail = stats.runningDescendantCount === 1
        ? '1 member running'
        : `${stats.runningDescendantCount} members running`;
    } else if (stats.ownStatus === 'spawning') {
      detail = 'Starting';
    } else {
      detail = 'Working';
    }
  } else if (stats.effectiveStatus === 'waiting') {
    detail = 'Joining children';
  } else if (stats.effectiveStatus === 'queued' || stats.effectiveStatus === 'planned') {
    detail = 'Queued';
  } else if (stats.effectiveStatus === 'paused') {
    detail = 'Paused';
  } else if (stats.effectiveStatus === 'blocked') {
    detail = 'Blocked';
  } else if (stats.isGroupFailed) {
    detail = stats.failedDescendantCount > 0 && !stats.isSelfFailed
      ? `${stats.failedDescendantCount} failed`
      : 'Failed';
  } else if (isStopped(stats.effectiveStatus)) {
    detail = 'Stopped';
  } else if (!modelLabel && stats.isGroupCompleted) {
    detail = 'Completed';
  }

  const clampedDepth = Math.min(depth, MAX_INDENT_DEPTH);
  const ageText = formatRelativeAge(stats.groupLastActivityAt, nowMs);
  const expanded = isSearchActive || !isCollapsed;

  return (
    <div
      className="eterx-workspace-agent-slot"
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: size,
        transform: `translateY(${start}px)`,
        paddingLeft: clampedDepth * INDENT_STEP_PX,
      }}
    >
      {clampedDepth > 0 && (
        <span className="eterx-workspace-agent-guides" aria-hidden="true">
          {Array.from({ length: clampedDepth }, (_, level) => (
            <span
              key={level}
              className={`eterx-workspace-agent-guide${ancestorRunning[level] ? ' is-running' : ''}`}
              style={{ left: level * INDENT_STEP_PX + 10 }}
            />
          ))}
        </span>
      )}
      {isGroupLeader ? (
        <button
          type="button"
          className={`eterx-workspace-agent-chevron${stats.isGroupRunning ? ' is-running' : ''}`}
          aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${agent.name} group (${stats.descendantCount} members${stats.isGroupRunning ? `, ${stats.groupRunningCount} running` : ''})`}
          aria-expanded={expanded}
          onClick={() => onToggleCollapse(row.id)}
        >
          <ChevronRight size={12} strokeWidth={2} style={{ transform: expanded ? 'rotate(90deg)' : undefined }} />
        </button>
      ) : (
        <span className="eterx-workspace-agent-chevron-spacer" aria-hidden="true" />
      )}
      <AgentRow
        name={agent.name}
        metaLabel={modelLabel}
        detail={detail}
        live={isLiveDetail}
        status={stats.effectiveStatus}
        selected={selected}
        icon={(
          <SubAgentIconContent
            name={agent.name}
            assetIndex={assetIndex}
            provider={effectiveProvider}
            useCustomIcon={useCustomIcon}
          />
        )}
        isProviderFrame={!useCustomIcon}
        unreadCount={Number(agent.unreadCount || 0)}
        ageText={ageText}
        groupCount={stats.descendantCount}
        groupRunningCount={stats.groupRunningCount}
        failedDescendantCount={stats.failedDescendantCount}
        isGroupLeader={isGroupLeader}
        lifecycleKey={row.id}
        startedAt={stats.groupStartedAt}
        endedAt={stats.groupCompletedAt}
        durationMs={stats.groupDurationMs}
        onSelect={() => onSelect(selectIdentity)}
      />
    </div>
  );
});

function SubAgentsContextMenu({
  point,
  useCustomIcon,
  showRunning,
  showCompleted,
  onToggleCustomIcon,
  onToggleShowRunning,
  onToggleShowCompleted,
  onClose,
}: {
  point: ContextMenuState;
  useCustomIcon: boolean;
  showRunning: boolean;
  showCompleted: boolean;
  onToggleCustomIcon: () => void;
  onToggleShowRunning: () => void;
  onToggleShowCompleted: () => void;
  onClose: () => void;
}) {
  const zoom = typeof document !== 'undefined' ? (document.body.currentCSSZoom || 1) : 1;
  return createPortal(
    <Menu.Root key={`${point.x}:${point.y}`} open modal={false} onOpenChange={open => { if (!open) onClose(); }}>
      <Menu.Trigger
        tabIndex={-1}
        aria-hidden="true"
        style={{
          position: 'fixed',
          left: point.x / zoom,
          top: point.y / zoom,
          width: 1,
          height: 1,
          opacity: 0,
          pointerEvents: 'none',
        }}
      />
      <Menu.Content
        className="eterx-workspace-agents-menu"
        aria-label="Sub-agents view options"
        align="start"
        collisionPadding={8}
        sideOffset={4}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (point.anchor && (document.activeElement === document.body || document.activeElement?.closest('.eterx-workspace-agents-menu'))) {
            point.anchor.focus({ preventScroll: true });
          }
        }}
        onKeyDown={event => event.stopPropagation()}
        onContextMenu={event => event.preventDefault()}
      >
        <Menu.CheckboxItem
          className="eterx-workspace-agents-menu-item"
          checked={useCustomIcon}
          onSelect={event => event.preventDefault()}
          onCheckedChange={onToggleCustomIcon}
        >
          <span className="eterx-workspace-agents-menu-label">Use Custom Icon</span>
          <span className="eterx-workspace-agents-menu-check" aria-hidden="true">
            <Menu.ItemIndicator>
              <Check size={14} strokeWidth={2.2} />
            </Menu.ItemIndicator>
          </span>
        </Menu.CheckboxItem>

        <Menu.Separator className="eterx-workspace-agents-menu-sep" />

        <Menu.CheckboxItem
          className="eterx-workspace-agents-menu-item"
          checked={showRunning}
          onSelect={event => event.preventDefault()}
          onCheckedChange={onToggleShowRunning}
        >
          <span className="eterx-workspace-agents-menu-label">Show Running Chats</span>
          <span className="eterx-workspace-agents-menu-check" aria-hidden="true">
            <Menu.ItemIndicator>
              <Check size={14} strokeWidth={2.2} />
            </Menu.ItemIndicator>
          </span>
        </Menu.CheckboxItem>

        <Menu.CheckboxItem
          className="eterx-workspace-agents-menu-item"
          checked={showCompleted}
          onSelect={event => event.preventDefault()}
          onCheckedChange={onToggleShowCompleted}
        >
          <span className="eterx-workspace-agents-menu-label">Show Completed Chats</span>
          <span className="eterx-workspace-agents-menu-check" aria-hidden="true">
            <Menu.ItemIndicator>
              <Check size={14} strokeWidth={2.2} />
            </Menu.ItemIndicator>
          </span>
        </Menu.CheckboxItem>
      </Menu.Content>
    </Menu.Root>,
    document.body,
  );
}

function buildAgentTree({
  agents,
  collapsed,
  search,
  showRunningOnly,
  showCompletedOnly,
  mainProvider,
}: {
  agents: WorkspaceAgent[];
  collapsed: Set<string>;
  search: string;
  showRunningOnly: boolean;
  showCompletedOnly: boolean;
  mainProvider?: string;
}) {
  const nodes = new Map<string, WorkspaceAgent>();
  const aliases = new Map<string, string>();
  const suffixAliases = new Map<string, string | null>();
  const nameToIds = new Map<string, string[]>();

  for (const agent of agents) {
    const id = getAgentIdentity(agent);
    nodes.set(id, agent);
    const lowerName = String(agent.name || '').trim().toLowerCase();
    if (lowerName) {
      const existing = nameToIds.get(lowerName);
      if (existing) existing.push(id);
      else nameToIds.set(lowerName, [id]);
    }
    for (const rawAlias of [id, agent.id, agent.subAgentId, agent.subAgentChatId]) {
      const alias = String(rawAlias || '').trim();
      if (!alias) continue;
      aliases.set(alias, id);
      const suffix = getRawIdentitySuffix(alias);
      if (suffix) {
        if (!suffixAliases.has(suffix)) suffixAliases.set(suffix, id);
        else if (suffixAliases.get(suffix) !== id) suffixAliases.set(suffix, null);
      }
    }
  }

  const resolveParentAlias = (raw?: string): string | undefined => {
    const value = String(raw || '').trim();
    if (!value) return undefined;
    const direct = aliases.get(value);
    if (direct) return direct;
    const suffix = getRawIdentitySuffix(value);
    const bySuffix = suffix ? suffixAliases.get(suffix) : undefined;
    return bySuffix || undefined;
  };

  const parents = new Map<string, string>();
  for (const [id, agent] of nodes) {
    let parent = resolveParentAlias(agent.parentAgentId);
    if (!parent && agent.parentAgentName) {
      const parentName = agent.parentAgentName.trim().toLowerCase();
      if (parentName && parentName !== 'main') {
        const candidates = (nameToIds.get(parentName) || []).filter(candidate => candidate !== id);
        if (candidates.length === 1) {
          parent = candidates[0];
        } else if (candidates.length > 1) {
          const scoped = candidates.filter(candidate => {
            const c = nodes.get(candidate);
            return (agent.runScope && c?.runScope === agent.runScope)
              || (agent.turnScope && c?.turnScope === agent.turnScope);
          });
          if (scoped.length === 1) parent = scoped[0];
        }
      }
    }
    if (parent && parent !== id) parents.set(id, parent);
  }

  // Break cycles so orphaned or malformed recovered traces remain visible.
  for (const id of nodes.keys()) {
    const seen = new Set([id]);
    let current = parents.get(id);
    while (current) {
      if (seen.has(current)) {
        parents.delete(id);
        break;
      }
      seen.add(current);
      current = parents.get(current);
    }
  }

  const children = new Map<string, string[]>();
  for (const id of nodes.keys()) {
    const parent = parents.get(id) || '';
    const branch = children.get(parent);
    if (branch) branch.push(id);
    else children.set(parent, [id]);
  }

  // Bottom-up recursive group status rollup (leader + full nested subtree).
  const statsMap = new Map<string, GroupStats>();
  const computing = new Set<string>();
  const computeStats = (id: string): GroupStats => {
    const cached = statsMap.get(id);
    if (cached) return cached;
    const agent = nodes.get(id)!;
    const ownStatus = normalizeStatus(agent.status);
    const isSelfRunning = isRunning(ownStatus);
    const isSelfCompleted = isCompleted(ownStatus);
    const isSelfFailed = isFailed(ownStatus);
    const isSelfPending = isPending(ownStatus);

    const ownStart = normalizeLifecycleTimestamp(agent.startedAt) ?? undefined;
    const ownEnd = normalizeLifecycleTimestamp(agent.completedAt) ?? undefined;
    const ownDuration = typeof agent.durationMs === 'number' && Number.isFinite(agent.durationMs) && agent.durationMs >= 0
      ? agent.durationMs
      : undefined;
    const ownActivity = normalizeLifecycleTimestamp(agent.lastActivityAt) ?? ownEnd ?? ownStart;

    let descendantCount = 0;
    let runningDescendantCount = 0;
    let completedDescendantCount = 0;
    let failedDescendantCount = 0;
    let pendingDescendantCount = 0;
    let earliestRunningStart = isSelfRunning ? ownStart : undefined;
    let latestActivity = ownActivity;

    const directChildren = children.get(id) || [];
    if (!computing.has(id)) {
      computing.add(id);
      for (const childId of directChildren) {
        const childStats = computeStats(childId);
        descendantCount += 1 + childStats.descendantCount;
        runningDescendantCount += childStats.groupRunningCount;
        completedDescendantCount += (childStats.isSelfCompleted ? 1 : 0) + childStats.completedDescendantCount;
        failedDescendantCount += (childStats.isSelfFailed ? 1 : 0) + childStats.failedDescendantCount;
        pendingDescendantCount += (childStats.isSelfPending ? 1 : 0) + childStats.pendingDescendantCount;

        if (childStats.isGroupRunning && childStats.groupStartedAt !== undefined) {
          earliestRunningStart = earliestRunningStart === undefined
            ? childStats.groupStartedAt
            : Math.min(earliestRunningStart, childStats.groupStartedAt);
        }
        if (childStats.groupLastActivityAt !== undefined) {
          latestActivity = latestActivity === undefined
            ? childStats.groupLastActivityAt
            : Math.max(latestActivity, childStats.groupLastActivityAt);
        }
      }
      computing.delete(id);
    }

    const groupRunningCount = (isSelfRunning ? 1 : 0) + runningDescendantCount;
    const isGroupRunning = groupRunningCount > 0;
    const isGroupPending = !isGroupRunning && (isSelfPending || pendingDescendantCount > 0);
    const isGroupFailed = !isGroupRunning && !isGroupPending && (isSelfFailed || failedDescendantCount > 0);
    const isGroupCompleted = !isGroupRunning && !isGroupPending && !isGroupFailed
      && (isSelfCompleted || (descendantCount > 0 && completedDescendantCount === descendantCount));

    let effectiveStatus = ownStatus;
    if (isGroupRunning) {
      effectiveStatus = 'running';
    } else if (isGroupPending) {
      effectiveStatus = isSelfPending ? ownStatus : 'waiting';
    } else if (isGroupFailed) {
      effectiveStatus = ownStatus === 'blocked' ? 'blocked' : 'failed';
    } else if (isGroupCompleted) {
      effectiveStatus = 'completed';
    }

    const groupStartedAt = isGroupRunning
      ? (ownStart ?? earliestRunningStart)
      : ownStart;

    const stats: GroupStats = {
      ownStatus,
      effectiveStatus,
      isSelfRunning,
      isSelfCompleted,
      isSelfFailed,
      isSelfPending,
      directChildCount: directChildren.length,
      descendantCount,
      runningDescendantCount,
      completedDescendantCount,
      failedDescendantCount,
      pendingDescendantCount,
      groupRunningCount,
      isGroupRunning,
      isGroupCompleted,
      isGroupFailed,
      isGroupPending,
      groupStartedAt,
      groupCompletedAt: isGroupRunning ? undefined : ownEnd,
      groupDurationMs: isGroupRunning ? undefined : ownDuration,
      groupLastActivityAt: latestActivity,
    };
    statsMap.set(id, stats);
    return stats;
  };

  for (const id of nodes.keys()) computeStats(id);

  // Filter strictly at the root-group boundary so if ANY member of a group is
  // running, the ENTIRE group stays classified and visible as running.
  const hasFilter = showRunningOnly || showCompletedOnly;
  const rootIds = children.get('') || [];
  const allowedByFilter = new Set<string>();
  const addSubtree = (rootId: string) => {
    const walk = [rootId];
    while (walk.length) {
      const current = walk.pop()!;
      if (allowedByFilter.has(current)) continue;
      allowedByFilter.add(current);
      const branch = children.get(current);
      if (branch) {
        for (const childId of branch) walk.push(childId);
      }
    }
  };

  let runningGroupsCount = 0;
  let totalRunningAgents = 0;
  for (const id of nodes.keys()) {
    if (statsMap.get(id)?.isSelfRunning) totalRunningAgents += 1;
  }
  for (const rootId of rootIds) {
    const rootStats = statsMap.get(rootId)!;
    if (rootStats.isGroupRunning) runningGroupsCount += 1;
    const matchesFilter = !hasFilter
      || (showRunningOnly && rootStats.isGroupRunning)
      || (showCompletedOnly && rootStats.isGroupCompleted);
    if (matchesFilter) addSubtree(rootId);
  }

  const included = new Set<string>();
  for (const id of allowedByFilter) {
    const agent = nodes.get(id)!;
    const modelText = resolveAgentModelLabel(agent.model, agent.provider) || '';
    if (
      !search
      || `${agent.name} ${agent.task || ''} ${agent.currentAction || ''} ${agent.status || ''} ${modelText} ${agent.provider || ''}`
        .toLocaleLowerCase()
        .includes(search)
    ) {
      included.add(id);
      let parent = parents.get(id);
      while (parent && allowedByFilter.has(parent)) {
        included.add(parent);
        parent = parents.get(parent);
      }
    }
  }

  const providerCache = new Map<string, string | undefined>();
  const resolveProvider = (id: string): string | undefined => {
    if (providerCache.has(id)) return providerCache.get(id);
    const agent = nodes.get(id);
    const own = String(agent?.provider || '').trim().toLowerCase();
    if (own) {
      providerCache.set(id, own);
      return own;
    }
    const parentId = parents.get(id);
    const inherited = parentId ? resolveProvider(parentId) : (String(mainProvider || '').trim().toLowerCase() || undefined);
    providerCache.set(id, inherited);
    return inherited;
  };

  const rows: TreeRow[] = [];
  const stack: Array<{ id: string; depth: number; ancestorRunning: boolean[] }> = [];
  for (let i = rootIds.length - 1; i >= 0; i -= 1) {
    stack.push({ id: rootIds[i], depth: 0, ancestorRunning: [] });
  }
  while (stack.length) {
    const item = stack.pop()!;
    if (!included.has(item.id)) continue;
    const agent = nodes.get(item.id)!;
    const branch = (children.get(item.id) || []).filter(childId => included.has(childId));
    const stats = statsMap.get(item.id)!;
    const effectiveProvider = resolveProvider(item.id);
    const modelLabel = resolveAgentModelLabel(agent.model, agent.provider || effectiveProvider);

    rows.push({
      id: item.id,
      agent,
      depth: item.depth,
      ancestorRunning: item.ancestorRunning,
      childrenCount: branch.length,
      stats,
      effectiveProvider,
      modelLabel,
    });

    if (search || !collapsed.has(item.id)) {
      const nextAncestors = [...item.ancestorRunning, stats.isGroupRunning];
      for (let i = branch.length - 1; i >= 0; i -= 1) {
        stack.push({ id: branch[i], depth: item.depth + 1, ancestorRunning: nextAncestors });
      }
    }
  }

  return {
    rows,
    parents,
    aliases,
    runningGroupsCount,
    totalRunningAgents,
    visibleAgentCount: included.size,
  };
}

export function WorkspaceSubAgents({
  agents,
  activeAgentId,
  assetIndexes,
  mainChatTitle,
  mainStatus,
  mainProvider,
  mainModel,
  mainStartedAt,
  mainUpdatedAt,
  available,
  onSelect,
}: WorkspaceSubAgentsProps) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const useCustomIcon = useSyncExternalStore(subscribeCustomIcon, readCustomIconSnapshot, () => true);
  const viewFilters = useSyncExternalStore(subscribeViewFilters, getViewFilterSnapshot, () => SERVER_VIEW_FILTER_SNAPSHOT);
  const listRef = useRef<HTMLElement | null>(null);
  const revealedSelection = useRef<string | null>(null);
  const pendingSelectionScroll = useRef<string | null>(null);
  const groupId = useId();
  const hasFilter = viewFilters.showRunning || viewFilters.showCompleted;
  const showSearch = agents.length > 5;
  const search = showSearch ? query.trim().toLocaleLowerCase() : '';

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => subscribeVisibleInterval(() => setNowMs(Date.now()), 30_000), []);

  const tree = useMemo(
    () =>
      buildAgentTree({
        agents,
        collapsed,
        search,
        showRunningOnly: viewFilters.showRunning,
        showCompletedOnly: viewFilters.showCompleted,
        mainProvider,
      }),
    [agents, collapsed, search, viewFilters.showRunning, viewFilters.showCompleted, mainProvider],
  );

  const virtualizer = useVirtualizer({
    count: tree.rows.length,
    getScrollElement: () => listRef.current,
    getItemKey: index => tree.rows[index].id,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  useEffect(() => {
    if (!activeAgentId) {
      revealedSelection.current = null;
      return;
    }
    if (revealedSelection.current === activeAgentId) return;
    const id = tree.aliases.get(activeAgentId);
    if (!id) return;
    revealedSelection.current = activeAgentId;
    pendingSelectionScroll.current = activeAgentId;
    const ancestors: string[] = [];
    let parent = tree.parents.get(id);
    while (parent) {
      ancestors.push(parent);
      parent = tree.parents.get(parent);
    }
    if (ancestors.some(ancestor => collapsed.has(ancestor))) {
      setCollapsed(current => {
        const next = new Set(current);
        ancestors.forEach(ancestor => next.delete(ancestor));
        return next;
      });
    }
  }, [activeAgentId, tree.parents, tree.aliases, collapsed]);

  useEffect(() => {
    const pending = pendingSelectionScroll.current;
    if (!pending) return;
    const id = tree.aliases.get(pending);
    const index = tree.rows.findIndex(row => row.id === id);
    if (index < 0) return;
    virtualizer.scrollToIndex(index, { align: 'auto' });
    pendingSelectionScroll.current = null;
  }, [tree.rows, tree.aliases, virtualizer]);

  const handleToggleCollapse = useCallback((id: string) => {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleSelectMain = useCallback(() => onSelect(null), [onSelect]);

  const handleToggleCustomIcon = useCallback(() => {
    setUseCustomIconPreference(!useCustomIcon);
  }, [useCustomIcon]);

  const handleToggleShowRunning = useCallback(() => {
    updateViewFilters({ showRunning: !viewFilters.showRunning });
  }, [viewFilters.showRunning]);

  const handleToggleShowCompleted = useCallback(() => {
    updateViewFilters({ showCompleted: !viewFilters.showCompleted });
  }, [viewFilters.showCompleted]);

  const handleClearFilters = useCallback(() => {
    updateViewFilters({ showRunning: false, showCompleted: false });
  }, []);

  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, [contenteditable="true"]')) return;
    event.preventDefault();
    event.stopPropagation();
    const anchor = target?.closest<HTMLElement>('button, [tabindex]') ?? event.currentTarget;
    setContextMenu({ x: event.clientX, y: event.clientY, anchor });
  }, []);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null;
    if (
      (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
      && !target?.closest('input, textarea, [contenteditable="true"]')
    ) {
      event.preventDefault();
      event.stopPropagation();
      const anchor = target ?? event.currentTarget;
      const rect = anchor.getBoundingClientRect();
      setContextMenu({ x: rect.left + 8, y: rect.bottom + 4, anchor });
    }
  }, []);

  const normalizedMainStatus = normalizeStatus(mainStatus);
  const mainModelLabel = resolveAgentModelLabel(mainModel, mainProvider);
  const mainAgeText = formatRelativeAge(mainUpdatedAt, nowMs);
  const activeFilterLabel = viewFilters.showRunning && viewFilters.showCompleted
    ? 'Running & Completed'
    : viewFilters.showRunning
      ? 'Running only'
      : viewFilters.showCompleted
        ? 'Completed only'
        : '';

  const emptyFilterTitle = viewFilters.showRunning && !viewFilters.showCompleted
    ? 'No running chats'
    : viewFilters.showCompleted && !viewFilters.showRunning
      ? 'No completed chats'
      : 'No matching agents';

  const emptyFilterBody = hasFilter && !search
    ? 'Turn off the view filter or right-click to adjust visible chats.'
    : 'Try a different name, model, or task.';

  return (
    <section
      className="eterx-workspace-agents"
      aria-label="Sub-Agents"
      onContextMenu={handleContextMenu}
      onKeyDown={handleKeyDown}
    >
      {available && (
        <div className="eterx-workspace-agents-sticky">
          <div className="eterx-workspace-agents-main">
            <AgentRow
              name="Main chat"
              metaLabel={mainChatTitle}
              detail={mainModelLabel}
              status={normalizedMainStatus}
              selected={!activeAgentId}
              icon={<EterxLogo size={24} />}
              ageText={mainAgeText}
              mainVariant
              lifecycleKey="main-chat"
              startedAt={isRunning(normalizedMainStatus) ? mainStartedAt : undefined}
              onSelect={handleSelectMain}
            />
          </div>

          {agents.length > 0 && showSearch && (
            <div className="eterx-workspace-agents-search">
              <Search size={14} aria-hidden="true" />
              <input
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape' && query) {
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery('');
                  }
                }}
                placeholder="Find an agent or model"
                aria-label="Find an agent"
                autoComplete="off"
                spellCheck={false}
              />
              {query && (
                <button type="button" aria-label="Clear agent search" onClick={() => setQuery('')}>
                  <X size={13} />
                </button>
              )}
            </div>
          )}

          {agents.length > 0 && (
            <div className="eterx-workspace-agents-section" id={groupId}>
              <span className="eterx-workspace-agents-section-title">
                <span>Agent tree</span>
                {activeFilterLabel && (
                  <button
                    type="button"
                    className="eterx-workspace-agents-filter-chip"
                    onClick={handleClearFilters}
                    title="Clear view filter"
                  >
                    <span>{activeFilterLabel}</span>
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </span>
              <span className="eterx-workspace-agents-section-meta">
                {tree.totalRunningAgents > 0 && (
                  <span
                    className="eterx-workspace-agents-running"
                    role="status"
                    title={`${tree.totalRunningAgents} running across ${tree.runningGroupsCount} ${tree.runningGroupsCount === 1 ? 'group' : 'groups'}`}
                  >
                    <span className="eterx-workspace-agents-running-dot" aria-hidden="true" />
                    {tree.totalRunningAgents} running
                  </span>
                )}
                <span>
                  {search || hasFilter ? `${tree.visibleAgentCount}/${agents.length}` : agents.length}
                </span>
              </span>
            </div>
          )}
        </div>
      )}

      {available && agents.length > 0 ? (
        <nav
          ref={listRef}
          className="eterx-workspace-agents-list eterx-scrollbar"
          aria-labelledby={groupId}
        >
          {tree.rows.length > 0 ? (
            <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
              {virtualizer.getVirtualItems().map(item => {
                const row = tree.rows[item.index];
                const agent = row.agent;
                const identity = agent.id || agent.subAgentChatId || agent.subAgentId || agent.name;
                return (
                  <VirtualAgentRowItem
                    key={row.id}
                    row={row}
                    start={item.start}
                    size={item.size}
                    selected={Boolean(activeAgentId && agentIdentitiesOverlap(agent, activeAgentId))}
                    isCollapsed={collapsed.has(row.id)}
                    isSearchActive={Boolean(search)}
                    useCustomIcon={useCustomIcon}
                    assetIndex={assetIndexes[agent.name] ?? assetIndexes[identity]}
                    nowMs={nowMs}
                    onToggleCollapse={handleToggleCollapse}
                    onSelect={onSelect}
                  />
                );
              })}
            </div>
          ) : (
            <div className="eterx-workspace-agents-no-results" role="status">
              <Search size={20} aria-hidden="true" />
              <strong>{emptyFilterTitle}</strong>
              <p>{emptyFilterBody}</p>
              {hasFilter && (
                <button type="button" className="eterx-workspace-agents-clear-btn" onClick={handleClearFilters}>
                  Show all chats
                </button>
              )}
            </div>
          )}
        </nav>
      ) : (
        <div className="eterx-workspace-agents-empty">
          <span><Network size={22} strokeWidth={1.6} aria-hidden="true" /></span>
          <h3>{available ? 'No sub-agents yet' : 'Open a chat to see its agents'}</h3>
          <p>{available ? 'When a task is delegated, its agent will appear here. Select an agent to follow its work or send a message.' : 'Sub-agents stay with the conversation that created them.'}</p>
        </div>
      )}

      {contextMenu && (
        <SubAgentsContextMenu
          point={contextMenu}
          useCustomIcon={useCustomIcon}
          showRunning={viewFilters.showRunning}
          showCompleted={viewFilters.showCompleted}
          onToggleCustomIcon={handleToggleCustomIcon}
          onToggleShowRunning={handleToggleShowRunning}
          onToggleShowCompleted={handleToggleShowCompleted}
          onClose={() => setContextMenu(null)}
        />
      )}
    </section>
  );
}
