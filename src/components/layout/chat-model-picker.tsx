'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useIsPresent } from 'framer-motion';
import { Check, ChevronDown, ChevronRight, Layers3, LoaderCircle, Search, Settings2, X, Zap } from 'lucide-react';
import { filterModelGroups, groupModelsByProvider } from '../../lib/agent/model-presentation';
import type { MainAgentProvider, MainAgentThinkingLevel, ModelThinkingOption } from '../../lib/agent/model-routing';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { ModelProviderIconAsset } from '../ui/provider-icon';
import { ModelBadges, usePausedProviders } from '../updates/model-badges';

type PickerModel = {
  optionKey: string;
  provider: MainAgentProvider;
  label: string;
  modelName: string;
};

type PickerScrollKey = MainAgentProvider | 'providers';
export type ModelPickerScrollPositions = Map<PickerScrollKey, number>;

type ChatModelPickerProps<Model extends PickerModel> = {
  id: string;
  anchorRef: RefObject<HTMLDivElement | null>;
  openBelow: boolean;
  models: Model[];
  loading: boolean;
  onOpenApiSettings?: () => void;
  onOpenSubscriptionSettings?: () => void;
  onOpenClaudeCodeSettings?: () => void;
  selectedModel: Model | null;
  browsedProvider: MainAgentProvider | null;
  onBrowseProvider: (provider: MainAgentProvider) => void;
  scrollPositions: RefObject<ModelPickerScrollPositions>;
  providerLabels: Record<MainAgentProvider, string>;
  getThinkingOptions: (model: Model) => ModelThinkingOption[];
  getThinkingLevel: (model: Model) => MainAgentThinkingLevel | null;
  getFastMode: (model: Model) => boolean | null;
  onSelectModel: (model: Model) => void;
  onSelectThinking: (model: Model, level: MainAgentThinkingLevel) => void;
  onChangeFastMode: (model: Model, enabled: boolean) => void;
  onClose: () => void;
};

function PickerScrollPane({ resetKey, revealSelection, scrollKey, scrollPositions, children }: {
  resetKey: string;
  revealSelection: boolean;
  scrollKey?: PickerScrollKey;
  scrollPositions: RefObject<ModelPickerScrollPositions>;
  children: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const isPresent = useIsPresent();

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const savedScrollTop = scrollKey === undefined ? undefined : scrollPositions.current.get(scrollKey);
    if (savedScrollTop !== undefined) {
      // Restore after AdaptiveMenu has fit the pane to the viewport.
      const frame = requestAnimationFrame(() => { list.scrollTop = savedScrollTop; });
      return () => cancelAnimationFrame(frame);
    }
    list.scrollTop = 0;
    const selected = revealSelection && list.querySelector<HTMLElement>('[data-reveal-choice][aria-pressed="true"]');
    if (!selected) return;
    const reveal = () => {
      const start = selected.offsetTop;
      const end = start + selected.offsetHeight;
      if (start < list.scrollTop || end > list.scrollTop + list.clientHeight) {
        list.scrollTop = start - (list.clientHeight - selected.offsetHeight) / 2;
      }
    };
    reveal();
    // AdaptiveMenu may shorten the pane after its children mount.
    const frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [resetKey, revealSelection, scrollKey, scrollPositions]);

  return (
    <div ref={listRef} className="eterx-model-picker-scroll eterx-composer-scroll-fade" data-menu-scroll-region onScroll={event => {
      if (isPresent && scrollKey !== undefined) {
        scrollPositions.current.set(scrollKey, event.currentTarget.scrollTop);
      }
    }}>
      <div className="eterx-model-picker-choices">{children}</div>
    </div>
  );
}

function listIndexForKey(key: string, current: number, length: number): number | null {
  switch (key) {
    case 'Home': return 0;
    case 'End': return length - 1;
    case 'ArrowDown': return current + 1;
    case 'ArrowUp': return current - 1;
    default: return null;
  }
}

const modelLabelKey = (model: PickerModel) => `${model.provider}:${model.label.toLowerCase()}`;

export function ChatModelPicker<Model extends PickerModel>({
  id, anchorRef, openBelow, models, loading, onOpenApiSettings, onOpenSubscriptionSettings, onOpenClaudeCodeSettings,
  selectedModel, browsedProvider, onBrowseProvider, scrollPositions,
  providerLabels, getThinkingOptions, getThinkingLevel, getFastMode,
  onSelectModel, onSelectThinking, onChangeFastMode, onClose,
}: ChatModelPickerProps<Model>) {
  const paused = usePausedProviders();
  const [search, setSearch] = useState('');
  const [thinkingAnchor, setThinkingAnchor] = useState<{ key: string; button: HTMLButtonElement } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const providerListRef = useRef<HTMLDivElement>(null);
  const thinkingChoicesRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const thinkingChoicesId = useId();
  const isPresent = useIsPresent();

  const groups = useMemo(() => groupModelsByProvider(models), [models]);
  const duplicateLabels = useMemo(() => {
    const labels = new Set<string>();
    const duplicates = new Set<string>();
    for (const model of models) {
      const key = modelLabelKey(model);
      if (labels.has(key)) duplicates.add(key);
      labels.add(key);
    }
    return duplicates;
  }, [models]);
  const query = search.trim();
  const matchingGroups = useMemo(() => filterModelGroups(groups, query, providerLabels), [groups, query, providerLabels]);
  const matchCount = query ? matchingGroups.reduce((count, item) => count + item.models.length, 0) : 0;
  const group = groups.find(item => item.provider === browsedProvider)
    ?? groups.find(item => item.provider === selectedModel?.provider)
    ?? groups[0];
  const visibleRows = Math.min(8, groups.reduce((largest, item) => Math.max(largest, item.models.length), Math.max(3, groups.length)));
  const menuHeight = 120 + 39 * visibleRows;

  const closeThinking = (restoreFocus = false) => {
    if (restoreFocus && thinkingAnchor) {
      const target = thinkingAnchor.button.isConnected ? thinkingAnchor.button : searchRef.current;
      target?.focus();
    }
    setThinkingAnchor(null);
  };

  useEffect(() => {
    if (!isPresent) return;
    const handleOutside = (event: Event) => {
      const path = event.composedPath();
      if ([anchorRef.current, menuRef.current].some(node => node && path.includes(node))) return;
      onClose();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      onClose();
      anchorRef.current?.querySelector('button')?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', handleOutside, true);
    document.addEventListener('focusin', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handleOutside, true);
      document.removeEventListener('focusin', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [anchorRef, isPresent, onClose]);

  useLayoutEffect(() => {
    if (!thinkingAnchor || !isPresent) return;
    const choices = thinkingChoicesRef.current;
    const target = choices?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? choices?.querySelector('button');
    target?.focus();
  }, [isPresent, thinkingAnchor]);

  const clearSearch = () => {
    closeThinking();
    setSearch('');
    searchRef.current?.focus({ preventScroll: true });
  };
  const modelButtons = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-model-choice]:not(:disabled)') ?? []);
  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && search) {
      event.preventDefault();
      clearSearch();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && (event.key !== 'Enter' || !query)) return;
    const buttons = modelButtons();
    if (!buttons.length) return;
    event.preventDefault();
    if (event.key === 'Enter' && buttons.length === 1) buttons[0].click();
    else (event.key === 'ArrowUp' ? buttons.at(-1) : buttons[0])?.focus();
  };
  const onModelKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const buttons = modelButtons();
    const next = listIndexForKey(event.key, buttons.indexOf(event.currentTarget), buttons.length);
    if (next === null) return;
    event.preventDefault();
    if (next < 0) searchRef.current?.focus({ preventScroll: true });
    else buttons[next]?.focus();
  };

  const browseProvider = (provider: MainAgentProvider) => {
    closeThinking();
    onBrowseProvider(provider);
  };

  const onProviderKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const buttons = modelButtons();
      (buttons.find(button => button.getAttribute('aria-pressed') === 'true') ?? buttons[0])?.focus();
      return;
    }
    const buttons = Array.from(providerListRef.current?.querySelectorAll('button') ?? []);
    const next = listIndexForKey(event.key, buttons.indexOf(event.currentTarget), buttons.length);
    if (next === null) return;
    event.preventDefault();
    if (next < 0) searchRef.current?.focus({ preventScroll: true });
    else {
      buttons[next]?.click();
      buttons[next]?.focus();
    }
  };

  const renderModel = (model: Model) => {
    const unavailable = paused.has(model.provider);
    const options = unavailable ? [] : getThinkingOptions(model);
    const fast = unavailable ? null : getFastMode(model);
    const level = options.length ? options.find(option => option.id === getThinkingLevel(model)) : undefined;
    const expanded = options.length > 0 && thinkingAnchor?.key === model.optionKey;
    const isSelected = model.optionKey === selectedModel?.optionKey;
    const showModelId = duplicateLabels.has(modelLabelKey(model));
    return (
      <div key={model.optionKey} className="eterx-model-picker-entry" data-selected={isSelected || undefined} data-thinking-open={expanded || undefined}>
        <div className="eterx-model-picker-row">
          <button type="button" className="eterx-model-picker-model" aria-pressed={isSelected}
            data-model-choice data-reveal-choice disabled={unavailable} onKeyDown={onModelKeyDown}
            title={unavailable ? `${model.modelName} · Provider temporarily unavailable` : model.modelName} onClick={() => {
              anchorRef.current?.querySelector('button')?.focus({ preventScroll: true });
              if (query) {
                scrollPositions.current.delete(model.provider);
                scrollPositions.current.delete('providers');
              }
              onBrowseProvider(model.provider);
              onSelectModel(model);
            }}>
            <span className="eterx-model-picker-check" aria-hidden="true">{isSelected && <Check className="size-3.5" />}</span>
            <span className="eterx-model-picker-identity">
              <span className="eterx-model-picker-name">
                <span className="truncate">{model.label}</span>
                {unavailable ? <span className="eterx-model-picker-unavailable">Unavailable</span> : <ModelBadges provider={model.provider} modelId={model.modelName} />}
              </span>
              {showModelId && <span className="eterx-model-picker-model-id truncate">{model.modelName}</span>}
            </span>
          </button>
          {fast !== null && (
            <button type="button" className="eterx-model-picker-fast"
              aria-label={`Fast mode for ${model.label}`} aria-pressed={fast}
              title={`Fast ${fast ? 'on' : 'off'} · ${model.provider === 'openai' ? 'Higher API rates' : 'Uses plan or credits faster'}`}
              onClick={() => { closeThinking(); onChangeFastMode(model, !fast); }}>
              <Zap className="size-3.5" aria-hidden="true" />
            </button>
          )}
          {options.length > 0 && (
            <button type="button" className="eterx-model-picker-thinking-trigger"
              aria-label={`Thinking level for ${model.label}${level ? `, current level ${level.label}` : ''}`}
              aria-expanded={expanded} aria-controls={expanded ? thinkingChoicesId : undefined}
              onClick={event => {
                if (expanded) closeThinking();
                else setThinkingAnchor({ key: model.optionKey, button: event.currentTarget });
              }}>
              <span className="truncate">{level?.label ?? 'Thinking'}</span>
              <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
            </button>
          )}
        </div>
        {expanded && (
          <div id={thinkingChoicesId} ref={thinkingChoicesRef} className="eterx-model-picker-levels" role="group" aria-label={`Thinking level for ${model.label}`}>
            <div className="eterx-model-picker-levels-title" aria-hidden="true">Thinking level</div>
            <div className="eterx-model-picker-level-options" onKeyDown={event => {
              const key = event.key === 'ArrowLeft' ? 'ArrowUp' : event.key === 'ArrowRight' ? 'ArrowDown' : event.key;
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
              const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
              const next = listIndexForKey(key, buttons.indexOf(document.activeElement as HTMLButtonElement), buttons.length);
              if (next === null) return;
              event.preventDefault();
              buttons[(next + buttons.length) % buttons.length]?.focus();
            }}>
              {options.map(option => (
                <button key={option.id} type="button" aria-pressed={option.id === level?.id} onClick={() => {
                  onSelectThinking(model, option.id);
                  closeThinking(true);
                }}>{option.label}</button>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  };

  const hasChoices = query ? matchCount > 0 : Boolean(group);
  const hasProviderList = !query && Boolean(group);
  const emptyMessage = loading ? 'Loading models…' : query ? 'No matching models' : 'No models available';

  return (
    <AdaptiveMenu
      fade
      id={isPresent ? id : undefined}
      preferredSide={openBelow ? 'bottom' : 'top'}
      minPreferredSpace={216}
      heightLimit={menuHeight}
      style={{ height: menuHeight }}
      portalAnchorRef={anchorRef}
      menuRef={menuRef}
      initialFocusRef={searchRef}
      className="eterx-chat-model-picker"
      role="dialog"
      aria-labelledby={titleId}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && thinkingAnchor) {
          event.preventDefault();
          closeThinking(true);
        }
      }}
    >
      <div className="eterx-model-picker-header">
        <h2 id={titleId}>Choose model</h2>
        {onOpenApiSettings && (
          <button type="button" className="eterx-model-picker-settings" onClick={onOpenApiSettings}>
            <Settings2 className="size-3.5 shrink-0" aria-hidden="true" />
            API settings
          </button>
        )}
      </div>
      <div className="eterx-model-picker-search">
        <Search className="size-3.5" aria-hidden="true" />
        <input ref={searchRef} className="outline-hidden" aria-label="Search models and providers" placeholder="Search models or providers"
          value={search} onKeyDown={onSearchKeyDown} onChange={event => {
            closeThinking();
            setSearch(event.target.value);
          }} />
        {search && <button type="button" className="eterx-model-picker-clear" onClick={clearSearch} aria-label="Clear model search" title="Clear search">
          <X className="size-3.5" aria-hidden="true" />
        </button>}
      </div>
      {hasProviderList && group && (
        <label className="eterx-model-picker-provider-select">
          <span className="sr-only">Provider</span>
          <ModelProviderIconAsset provider={group.provider} className="eterx-model-provider-icon size-4" />
          <select value={group.provider} onChange={event => browseProvider(event.target.value as MainAgentProvider)}>
            {groups.map(({ provider }) => <option key={provider} value={provider}>{providerLabels[provider]}</option>)}
          </select>
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </label>
      )}
      <div className="eterx-model-picker-columns" data-browse={hasProviderList || undefined}>
        {hasProviderList && (
          <section ref={providerListRef} className="eterx-model-picker-pane eterx-model-picker-providers" aria-label="Providers">
            <div className="eterx-model-picker-heading">Providers</div>
            <PickerScrollPane resetKey="" revealSelection scrollPositions={scrollPositions} scrollKey="providers">
              {groups.map(({ provider }) => {
                const active = group?.provider === provider;
                return (
                  <button key={provider} type="button" className="eterx-model-picker-provider" aria-pressed={active}
                    data-reveal-choice tabIndex={active ? 0 : -1} title={providerLabels[provider]}
                    onKeyDown={onProviderKeyDown} onClick={() => browseProvider(provider)}>
                    <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-4" />
                    <span className="min-w-0 truncate">{providerLabels[provider]}</span>
                    {active && <ChevronRight className="ml-auto size-3.5 shrink-0" aria-hidden="true" />}
                  </button>
                );
              })}
            </PickerScrollPane>
          </section>
        )}
        <section className="eterx-model-picker-pane" aria-label={query ? 'Search results' : group ? `${providerLabels[group.provider]} models` : 'Models'}>
          {hasChoices && <div className="eterx-model-picker-heading" role={query ? 'status' : undefined}>
            {query ? `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}` : group && providerLabels[group.provider]}
          </div>}
          <PickerScrollPane key={query ? 'results' : group?.provider} resetKey={`${query}\n${selectedModel?.optionKey ?? ''}`} revealSelection={!query}
            scrollPositions={scrollPositions} scrollKey={query ? undefined : group?.provider}>
            {query ? matchingGroups.map(({ provider, models: matches }) => (
              <div key={provider} className="eterx-model-picker-result-group" role="group" aria-label={providerLabels[provider]}>
                <div className="eterx-model-picker-result-provider" aria-hidden="true">
                  <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-3.5" />
                  {providerLabels[provider]}
                </div>
                {matches.map(renderModel)}
              </div>
            )) : group?.models.map(renderModel)}
            {!hasChoices && (
              <div className="eterx-model-picker-empty">
                {loading ? <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                  : <Layers3 className="size-4" aria-hidden="true" />}
                <p role="status">{emptyMessage}</p>
                {!query && !loading && (onOpenSubscriptionSettings || onOpenClaudeCodeSettings) && (
                  <div className="eterx-model-picker-empty-actions">
                    {onOpenSubscriptionSettings && <button type="button" onClick={onOpenSubscriptionSettings}>Connect Antigravity</button>}
                    {onOpenClaudeCodeSettings && <button type="button" onClick={onOpenClaudeCodeSettings}>Connect Claude Code</button>}
                  </div>
                )}
              </div>
            )}
          </PickerScrollPane>
        </section>
      </div>
    </AdaptiveMenu>
  );
}
