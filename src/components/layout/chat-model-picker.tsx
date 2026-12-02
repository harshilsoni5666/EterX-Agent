'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useIsPresent } from 'framer-motion';
import { Check, ChevronDown, ChevronRight, LoaderCircle, Search, Star, X, Zap } from 'lucide-react';
import { filterModelGroups, groupModelsByProvider } from '../../lib/agent/model-presentation';
import type { MainAgentProvider, MainAgentThinkingLevel, ModelThinkingOption } from '../../lib/agent/model-routing';
import { setModelFavorite, useModelFavorites } from '../../lib/model-favorites';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { ModelProviderIconAsset } from '../ui/provider-icon';
import { ModelBadges, usePausedProviders } from '../updates/model-badges';

type PickerModel = {
  optionKey: string;
  provider: MainAgentProvider;
  label: string;
  modelName: string;
};

export type ModelPickerView = MainAgentProvider | 'favorites';
type PickerScrollKey = ModelPickerView | 'providers';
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
  browsedView: ModelPickerView | null;
  onBrowseView: (view: ModelPickerView) => void;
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
  selectedModel, browsedView, onBrowseView, scrollPositions,
  providerLabels, getThinkingOptions, getThinkingLevel, getFastMode,
  onSelectModel, onSelectThinking, onChangeFastMode, onClose,
}: ChatModelPickerProps<Model>) {
  const paused = usePausedProviders();
  const favoriteKeys = useModelFavorites();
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
  const favoriteGroups = useMemo(() => groupModelsByProvider(models.filter(model => favoriteKeys.has(model.optionKey))), [favoriteKeys, models]);
  const group = groups.find(item => item.provider === browsedView)
    ?? groups.find(item => item.provider === selectedModel?.provider)
    ?? groups[0];
  const activeView = browsedView === 'favorites' ? 'favorites' : group?.provider;
  const showingFavorites = !query && activeView === 'favorites';
  const groupedChoices = query ? matchingGroups : showingFavorites ? favoriteGroups : undefined;
  const visibleRows = Math.min(8, groups.reduce((largest, item) => Math.max(largest, item.models.length), Math.max(3, groups.length)));
  const menuHeight = 120 + 39 * visibleRows;

  const focusTrigger = useCallback(() => {
    anchorRef.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [anchorRef]);
  const dismissFromKeyboard = useCallback(() => {
    focusTrigger();
    onClose();
  }, [focusTrigger, onClose]);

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
      event.preventDefault();
      dismissFromKeyboard();
    };
    document.addEventListener('pointerdown', handleOutside, true);
    document.addEventListener('focusin', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handleOutside, true);
      document.removeEventListener('focusin', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [anchorRef, dismissFromKeyboard, isPresent, onClose]);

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
    else if (event.key === 'ArrowUp') buttons.at(-1)?.focus();
    else {
      const current = query ? undefined : buttons.find(button => button.getAttribute('aria-pressed') === 'true');
      (current ?? buttons[0]).focus();
    }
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

  const browseView = (view: ModelPickerView) => {
    closeThinking();
    onBrowseView(view);
  };

  const onProviderKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const buttons = modelButtons();
      (buttons.find(button => button.getAttribute('aria-pressed') === 'true') ?? buttons[0])?.focus();
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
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

  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && thinkingAnchor) {
      event.preventDefault();
      closeThinking(Boolean(thinkingChoicesRef.current?.contains(document.activeElement)));
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, button, select'));
    if (!event.shiftKey) controls.reverse();
    const edge = controls.find(element => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0);
    if (document.activeElement !== edge) return;
    event.preventDefault();
    dismissFromKeyboard();
  };

  const toggleFavorite = (key: string, button: HTMLButtonElement) => {
    const favorite = favoriteKeys.has(key);
    if (showingFavorites && favorite) {
      if (thinkingAnchor?.key === key) closeThinking();
      const stars = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-favorite-toggle]') ?? []);
      const index = stars.indexOf(button);
      (stars[index + 1] ?? stars[index - 1] ?? searchRef.current)?.focus();
    }
    setModelFavorite(key, !favorite);
  };

  const renderModel = (model: Model) => {
    const unavailable = paused.has(model.provider);
    const options = unavailable ? [] : getThinkingOptions(model);
    const fast = unavailable ? null : getFastMode(model);
    const level = options.length ? options.find(option => option.id === getThinkingLevel(model)) : undefined;
    const expanded = options.length > 0 && thinkingAnchor?.key === model.optionKey;
    const isSelected = model.optionKey === selectedModel?.optionKey;
    const isFavorite = favoriteKeys.has(model.optionKey);
    const showModelId = duplicateLabels.has(modelLabelKey(model));
    const modelDescription = showModelId ? `${model.label}, ${model.modelName}` : model.label;
    return (
      <div key={model.optionKey} className="eterx-model-picker-entry" data-selected={isSelected || undefined} data-thinking-open={expanded || undefined}>
        <div className="eterx-model-picker-row">
          <button type="button" className="eterx-model-picker-model" aria-pressed={isSelected}
            data-model-choice data-reveal-choice disabled={unavailable} onKeyDown={onModelKeyDown}
            title={unavailable ? `${model.modelName} · Provider temporarily unavailable` : model.modelName} onClick={() => {
              focusTrigger();
              if (query) {
                scrollPositions.current.delete(model.provider);
                scrollPositions.current.delete('providers');
              }
              if (!showingFavorites) onBrowseView(model.provider);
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
          <button type="button" className="eterx-model-picker-favorite-toggle" data-favorite-toggle
            aria-label={`Favorite ${modelDescription}`} aria-pressed={isFavorite}
            title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
            onClick={event => toggleFavorite(model.optionKey, event.currentTarget)}>
            <Star className="size-3.5" aria-hidden="true" />
          </button>
          {fast !== null && (
            <button type="button" className="eterx-model-picker-fast"
              aria-label={`Fast mode for ${modelDescription}`} aria-pressed={fast}
              title={`Fast ${fast ? 'on' : 'off'} · ${model.provider === 'openai' ? 'Higher API rates' : 'Uses plan or credits faster'}`}
              onClick={() => { closeThinking(); onChangeFastMode(model, !fast); }}>
              <Zap className="size-3.5" aria-hidden="true" />
            </button>
          )}
          {options.length > 0 && (
            <button type="button" className="eterx-model-picker-thinking-trigger"
              aria-label={`Thinking level for ${modelDescription}${level ? `, current level ${level.label}` : ''}`}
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
          <div id={thinkingChoicesId} ref={thinkingChoicesRef} className="eterx-model-picker-levels" role="group" aria-label={`Thinking level for ${modelDescription}`}>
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

  const hasChoices = groupedChoices ? groupedChoices.length > 0 : Boolean(group);
  const hasProviderList = !query && Boolean(group || showingFavorites);
  const heading = showingFavorites ? 'Favorites' : group && providerLabels[group.provider];
  const emptyMessage = loading ? 'Loading models…' : query ? 'No matching models'
    : showingFavorites ? (favoriteKeys.size ? 'No favorites available from connected providers' : 'Star a model to save it here')
      : 'No models available';

  return (
    <AdaptiveMenu
      animateFromAnchor
      id={isPresent ? id : undefined}
      preferredSide={openBelow ? 'bottom' : 'top'}
      minPreferredSpace={216}
      heightLimit={menuHeight}
      style={{ height: menuHeight }}
      portalAnchorRef={anchorRef}
      menuRef={menuRef}
      className="eterx-chat-model-picker"
      role="dialog"
      aria-labelledby={titleId}
      onClickCapture={event => {
        if (thinkingAnchor && !thinkingAnchor.button.closest('.eterx-model-picker-entry')?.contains(event.target as Node)) closeThinking();
      }}
      onKeyDown={onDialogKeyDown}
    >
      <h2 id={titleId} className="eterx-model-picker-title">Model</h2>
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
      {hasProviderList && activeView && (
        <label className="eterx-model-picker-provider-select">
          <span className="sr-only">Browse models</span>
          {activeView === 'favorites' ? <Star className="eterx-model-picker-favorites-icon size-4" aria-hidden="true" />
            : <ModelProviderIconAsset provider={activeView} className="eterx-model-provider-icon size-4" />}
          <select value={activeView} onChange={event => browseView(event.target.value as ModelPickerView)}>
            <option value="favorites">Favorites</option>
            {groups.map(({ provider }) => <option key={provider} value={provider}>{providerLabels[provider]}</option>)}
          </select>
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </label>
      )}
      <div className="eterx-model-picker-columns" data-browse={hasProviderList || undefined}>
        {hasProviderList && (
          <section ref={providerListRef} className="eterx-model-picker-pane eterx-model-picker-providers" aria-label="Browse models">
            <button type="button" className="eterx-model-picker-provider eterx-model-picker-favorites" aria-pressed={showingFavorites}
              tabIndex={showingFavorites ? 0 : -1} onKeyDown={onProviderKeyDown} onClick={() => browseView('favorites')}>
              <Star className="eterx-model-picker-favorites-icon size-4" aria-hidden="true" />
              <span className="min-w-0 truncate">Favorites</span>
            </button>
            <div className="eterx-model-picker-heading">Providers</div>
            <PickerScrollPane resetKey="" revealSelection scrollPositions={scrollPositions} scrollKey="providers">
              {groups.map(({ provider }) => {
                const active = activeView === provider;
                return (
                  <button key={provider} type="button" className="eterx-model-picker-provider" aria-pressed={active}
                    data-reveal-choice tabIndex={active ? 0 : -1} title={providerLabels[provider]}
                    onKeyDown={onProviderKeyDown} onClick={() => browseView(provider)}>
                    <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-4" />
                    <span className="min-w-0 truncate">{providerLabels[provider]}</span>
                    {active && <ChevronRight className="ml-auto size-3.5 shrink-0" aria-hidden="true" />}
                  </button>
                );
              })}
            </PickerScrollPane>
          </section>
        )}
        <section className="eterx-model-picker-pane" aria-label={query ? 'Search results' : showingFavorites ? 'Favorite models' : group ? `${providerLabels[group.provider]} models` : 'Models'}>
          {hasChoices && !query && <div className="eterx-model-picker-heading">{heading}</div>}
          <span className="sr-only" role="status">
            {hasChoices ? query ? `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}` : '' : emptyMessage}
          </span>
          <PickerScrollPane key={query ? 'results' : activeView} resetKey={`${query}\n${selectedModel?.optionKey ?? ''}`} revealSelection={!query}
            scrollPositions={scrollPositions} scrollKey={query ? undefined : activeView}>
            {groupedChoices ? groupedChoices.map(({ provider, models: matches }) => (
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
                {loading && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
                <p aria-hidden="true">{emptyMessage}</p>
                {!query && !showingFavorites && !loading && (onOpenApiSettings || onOpenSubscriptionSettings || onOpenClaudeCodeSettings) && (
                  <div className="eterx-model-picker-empty-actions">
                    {onOpenApiSettings && <button type="button" onClick={onOpenApiSettings}>Open API settings</button>}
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
