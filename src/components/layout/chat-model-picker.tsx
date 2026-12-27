'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { useIsPresent } from 'framer-motion';
import { Check, Search, Star, X, Zap } from 'lucide-react';
import { filterModelGroups, getModelPickerNames, groupModelsByProvider } from '../../lib/agent/model-presentation';
import type { MainAgentProvider, MainAgentThinkingLevel, ModelThinkingOption } from '../../lib/agent/model-routing';
import { isAccountModelProvider, MODEL_PROVIDER_ORDER } from '../../lib/agent/model-selector-store';
import { useAntigravity } from '../../lib/antigravity-client';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { setModelFavorite, useModelFavorites } from '../../lib/model-favorites';
import { useNativeProviders } from '../../lib/native-provider-client';
import { useModelCatalogPending } from '../../lib/model-catalog-client';
import { isNativeProvider, NATIVE_PROVIDERS, type SubscriptionProvider } from '../../lib/native-provider-contract';
import { subscriptionCatalogPending } from '../../lib/subscription-models-client';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { ModelProviderIconAsset } from '../ui/provider-icon';
import { ModelBadges, usePausedProviders } from '../updates/model-badges';
import { ComposerPermissionSelector, type ComposerPermissionState } from './composer-permissions';

type PickerModel = {
  optionKey: string;
  provider: MainAgentProvider;
  label: string;
  modelName: string;
};

type ModelPickerSource = 'subscription' | 'api';
type ModelPickerView = MainAgentProvider | 'favorites';
export type ModelPickerViews = Partial<Record<ModelPickerSource, ModelPickerView>>;
type PickerScrollKey = MainAgentProvider | `${'favorites' | 'providers'}:${ModelPickerSource}`;
export type ModelPickerScrollPositions = Map<PickerScrollKey, number>;
const SUBSCRIPTION_PROVIDERS = [
  'codex', 'claude-code', 'antigravity', ...NATIVE_PROVIDERS.filter(provider => provider !== 'claude-code'),
] as const satisfies readonly SubscriptionProvider[];

type ChatModelPickerProps<Model extends PickerModel> = {
  id: string;
  anchorRef: RefObject<HTMLDivElement | null>;
  openBelow: boolean;
  models: Model[];
  permission?: ComposerPermissionState;
  onOpenApiSettings?: () => void;
  onOpenSubscriptionSettings?: (provider: SubscriptionProvider) => void;
  selectedModel: Model | null;
  browsedViews: ModelPickerViews;
  onBrowseView: (source: ModelPickerSource, view: ModelPickerView) => void;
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

const JUMP_KEY_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

function formatJumpShortcut(index: number): string {
  const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || '');
  return `${isMac ? '⌘' : 'Ctrl+'}${index + 1}`;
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

function ProviderTooltip({ label, detail, visible, children }: {
  label: string;
  detail?: string;
  visible: boolean;
  children: ReactElement;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      {visible && <Tooltip.Portal>
        <Tooltip.Content className="eterx-model-picker-provider-tooltip" side="left" sideOffset={8}
          collisionPadding={12} hideWhenDetached>
          <strong>{label}</strong>
          {detail && <span>{detail}</span>}
        </Tooltip.Content>
      </Tooltip.Portal>}
    </Tooltip.Root>
  );
}

export function ChatModelPicker<Model extends PickerModel>({
  id, anchorRef, openBelow, models, permission, onOpenApiSettings, onOpenSubscriptionSettings,
  selectedModel, browsedViews, onBrowseView, scrollPositions,
  providerLabels, getThinkingOptions, getThinkingLevel, getFastMode,
  onSelectModel, onSelectThinking, onChangeFastMode, onClose,
}: ChatModelPickerProps<Model>) {
  const paused = usePausedProviders();
  const favoriteKeys = useModelFavorites();
  const codex = useChatGptSubscription();
  const antigravity = useAntigravity();
  const native = useNativeProviders();
  const [source, setSource] = useState<ModelPickerSource>('subscription');
  const [search, setSearch] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  const permissionMenuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const providerListRef = useRef<HTMLDivElement>(null);
  const providerRailContentRef = useRef<HTMLDivElement>(null);
  const [railIndicatorTop, setRailIndicatorTop] = useState<number | null>(null);
  const titleId = useId();
  const providerStatusId = useId();
  const reasoningTitleId = useId();
  const isPresent = useIsPresent();

  const catalog = useMemo(() => groupModelsByProvider(models), [models]);
  const catalogProviders = useMemo(() => new Set(catalog.map(item => item.provider)), [catalog]);
  const providerConnected = useCallback((provider: MainAgentProvider) => {
    if (provider === 'codex' && codex) return codex.available && codex.status === 'connected';
    if (provider === 'antigravity' && antigravity) return antigravity.supported && antigravity.connected;
    if (isNativeProvider(provider)) {
      const status = native?.providers[provider];
      if (status) {
        if (status.cliChecked && !status.version) return false;
        return status.accounts.some(account => account.id === status.activeAccountId && account.connected);
      }
    }
    return catalogProviders.has(provider);
  }, [antigravity, catalogProviders, codex, native]);
  const getSetupHint = (provider: MainAgentProvider) => {
    if (!isAccountModelProvider(provider)) return provider === activeView && loading
      ? 'Checking for models…' : 'Configure this provider in API settings.';
    if (provider === 'codex') return codex?.status === 'consent-required'
      ? 'Finish connecting your ChatGPT account in Settings.' : 'Connect your ChatGPT account in Settings.';
    if (provider === 'cursor') return 'Connect your Cursor account in Settings.';

    const status = provider === 'antigravity' ? antigravity : native?.providers[provider];
    if (status?.activity === 'checking-cli') return 'Checking for the CLI…';
    if (status?.activity === 'installing') return 'Downloading the CLI…';
    if (status?.cliChecked && !status.version) {
      const canDownload = 'canInstallCli' in status ? status.canInstallCli : status.supported;
      return canDownload ? 'CLI not found. Find or download it in Settings.' : 'CLI not found. Open Settings for installation options.';
    }
    return 'Connect an account in Settings to load models.';
  };
  const subscriptionSource = source === 'subscription';
  const providers: readonly MainAgentProvider[] = useMemo(
    () => subscriptionSource
      ? SUBSCRIPTION_PROVIDERS
      : [...MODEL_PROVIDER_ORDER].sort((left, right) => Number(catalogProviders.has(right)) - Number(catalogProviders.has(left))),
    [catalogProviders, subscriptionSource],
  );
  const groups = useMemo(
    () => catalog.filter(item => isAccountModelProvider(item.provider) === subscriptionSource && providerConnected(item.provider)),
    [catalog, providerConnected, subscriptionSource],
  );
  const modelNames = useMemo(() => getModelPickerNames(models), [models]);
  const query = search.trim();
  const matchingGroups = useMemo(
    () => (query ? filterModelGroups(groups, query, providerLabels) : []),
    [groups, providerLabels, query],
  );
  const matchCount = useMemo(
    () => matchingGroups.reduce((count, item) => count + item.models.length, 0),
    [matchingGroups],
  );
  const browsedView = browsedViews[source];
  const activeView = browsedView === 'favorites' || (browsedView && providers.includes(browsedView)) ? browsedView
    : groups.find(item => item.provider === selectedModel?.provider)?.provider
      ?? providers.find(provider => catalogProviders.has(provider) && providerConnected(provider))
      ?? providers[0];
  const provider = activeView === 'favorites' ? null : activeView;
  const loading = useModelCatalogPending(provider);
  const group = useMemo(
    () => groups.find(item => item.provider === provider),
    [groups, provider],
  );
  const showingFavorites = !query && activeView === 'favorites';
  const favoriteModels = useMemo(
    () => (showingFavorites ? groups.flatMap(item => item.models.filter(model => favoriteKeys.has(model.optionKey))) : undefined),
    [favoriteKeys, groups, showingFavorites],
  );
  const activeModel = selectedModel && !paused.has(selectedModel.provider) && providerConnected(selectedModel.provider) ? selectedModel : null;
  const activeModelName = activeModel ? modelNames.get(activeModel.optionKey) ?? activeModel.label : undefined;
  const reasoningOptions = activeModel ? getThinkingOptions(activeModel) : [];
  const reasoningLevel = activeModel && reasoningOptions.length ? getThinkingLevel(activeModel) : null;
  const fast = activeModel ? getFastMode(activeModel) : null;
  const visibleModelList = useMemo(
    () => (query ? matchingGroups.flatMap(item => item.models) : (favoriteModels ?? group?.models ?? [])),
    [favoriteModels, group?.models, matchingGroups, query],
  );
  const jumpShortcutByKey = useMemo(() => {
    const map = new Map<string, string>();
    const selectable = visibleModelList.filter(model => !paused.has(model.provider));
    for (const index of JUMP_KEY_INDICES) {
      const target = selectable[index];
      if (!target) break;
      map.set(target.optionKey, formatJumpShortcut(index));
    }
    return map;
  }, [paused, visibleModelList]);

  useLayoutEffect(() => {
    const content = providerRailContentRef.current;
    if (!content) return;
    const targetKey = query ? '' : activeView;
    const selectedItem = targetKey
      ? Array.from(content.querySelectorAll<HTMLElement>('[data-picker-rail-item]')).find(
          item => item.dataset.pickerRailItem === targetKey,
        )
      : undefined;
    if (!selectedItem) {
      setRailIndicatorTop(prev => (prev === null ? prev : null));
      return;
    }
    const nextTop = selectedItem.offsetTop + selectedItem.offsetHeight / 2 - 10;
    setRailIndicatorTop(prev => (prev === nextTop ? prev : nextTop));
  }, [activeView, providers, query, source]);

  const focusTrigger = useCallback(() => {
    anchorRef.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [anchorRef]);
  const dismissFromKeyboard = useCallback(() => {
    focusTrigger();
    onClose();
  }, [focusTrigger, onClose]);

  useEffect(() => {
    if (!isPresent) return;
    const handleOutside = (event: Event) => {
      const path = event.composedPath();
      if ([anchorRef.current, menuRef.current, permissionMenuRef.current].some(node => node && path.includes(node))) return;
      onClose();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (permissionMenuRef.current && event.composedPath().includes(permissionMenuRef.current)) return;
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

  const clearSearch = () => {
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
    if (event.key === 'ArrowLeft') {
      const currentProvider = providerListRef.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]');
      if (currentProvider) {
        event.preventDefault();
        currentProvider.focus();
      }
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const buttons = modelButtons();
    const next = listIndexForKey(event.key, buttons.indexOf(event.currentTarget), buttons.length);
    if (next === null) return;
    event.preventDefault();
    if (next < 0) searchRef.current?.focus({ preventScroll: true });
    else buttons[next]?.focus();
  };

  const browseView = (view: ModelPickerView) => {
    setSearch('');
    onBrowseView(source, view);
  };

  const onProviderKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const buttons = modelButtons();
      (buttons.find(button => button.getAttribute('aria-pressed') === 'true') ?? buttons[0]
        ?? menuRef.current?.querySelector<HTMLButtonElement>('.eterx-model-picker-setup-action') ?? searchRef.current)?.focus();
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
    if (!event.currentTarget.contains(event.target as Node)) return;
    const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || '');
    const jumpModifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (jumpModifier && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
      const selectable = visibleModelList.filter(model => !paused.has(model.provider));
      const target = selectable[Number(event.key) - 1];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        if (query) {
          scrollPositions.current.delete(target.provider);
          scrollPositions.current.delete(`providers:${source}`);
        }
        if (!showingFavorites) onBrowseView(source, target.provider);
        onSelectModel(target);
      }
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
      const stars = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-favorite-toggle]') ?? []);
      const index = stars.indexOf(button);
      (stars[index + 1] ?? stars[index - 1] ?? searchRef.current)?.focus();
    }
    setModelFavorite(key, !favorite);
  };

  const renderModel = (model: Model) => {
    const unavailable = paused.has(model.provider);
    const isSelected = model.optionKey === selectedModel?.optionKey;
    const isFavorite = favoriteKeys.has(model.optionKey);
    const modelLabel = modelNames.get(model.optionKey) ?? model.label;
    const jumpLabel = jumpShortcutByKey.get(model.optionKey);
    const labelId = `${titleId}-${model.optionKey}`;
    return (
      <div key={model.optionKey} className="eterx-model-picker-entry" data-selected={isSelected || undefined}>
        <div className="eterx-model-picker-row">
          <button type="button" className="eterx-model-picker-model" aria-pressed={isSelected} aria-labelledby={labelId}
            data-model-choice data-reveal-choice disabled={unavailable} onKeyDown={onModelKeyDown}
            title={unavailable ? `${model.modelName} · Provider temporarily unavailable` : model.modelName} onClick={() => {
              if (query) {
                scrollPositions.current.delete(model.provider);
                scrollPositions.current.delete(`providers:${source}`);
              }
              if (!showingFavorites) onBrowseView(source, model.provider);
              onSelectModel(model);
            }}>
            <ModelProviderIconAsset provider={model.provider} className="eterx-model-provider-icon size-4 shrink-0" />
            <span id={labelId} className="eterx-model-name-with-badges">
              <span className="truncate">{modelLabel}</span>
              {isSelected && <Check className="eterx-model-picker-check size-3.5 shrink-0" aria-hidden="true" />}
              {unavailable ? <span className="eterx-model-picker-unavailable">Unavailable</span> : <ModelBadges provider={model.provider} modelId={model.modelName} />}
            </span>
          </button>
          <div className="eterx-model-picker-row-actions">
            <button type="button" className="eterx-model-picker-favorite-toggle" data-favorite-toggle
              data-hover-reveal={showingFavorites ? 'true' : undefined}
              aria-label={`Favorite ${modelLabel}`} aria-pressed={isFavorite}
              title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
              onClick={event => toggleFavorite(model.optionKey, event.currentTarget)}>
              <Star className="size-3.5" aria-hidden="true" />
            </button>
            {jumpLabel && <kbd className="eterx-model-picker-kbd">{jumpLabel}</kbd>}
          </div>
        </div>
      </div>
    );
  };

  const hasChoices = query ? matchCount > 0 : favoriteModels ? favoriteModels.length > 0 : Boolean(group);
  const heading = showingFavorites ? 'Favorites' : provider && providerLabels[provider];
  const setupProvider = !query && !hasChoices ? provider : null;
  const setupSubscription = isAccountModelProvider(setupProvider) ? setupProvider : null;
  const setupNeeded = Boolean(setupProvider && !providerConnected(setupProvider));
  const waitingForModels = Boolean(setupProvider && (setupSubscription
    ? subscriptionCatalogPending(setupSubscription) && !(setupSubscription === 'codex' && codex?.catalogError)
    : loading));
  const openSetup = setupSubscription ? onOpenSubscriptionSettings && (() => onOpenSubscriptionSettings(setupSubscription)) : onOpenApiSettings;
  const sourceLabel = subscriptionSource ? 'subscription' : 'API';
  const emptyMessage = query ? `No matching ${sourceLabel} models`
    : showingFavorites ? `No ${sourceLabel} favorites`
    : waitingForModels ? 'Loading models…'
    : setupNeeded ? `Set up ${heading}`
    : setupProvider ? `No models from ${heading}` : 'No models available';
  const scrollKey: PickerScrollKey | undefined = query ? undefined : provider ?? `favorites:${source}`;

  return (
    <AdaptiveMenu
      animateFromAnchor
      id={isPresent ? id : undefined}
      preferredSide={openBelow ? 'bottom' : 'top'}
      minPreferredSpace={216}
      heightLimit={408}
      portalAnchorRef={anchorRef}
      menuRef={menuRef}
      className="eterx-chat-model-picker eterx-frosted-overlay"
      role="dialog"
      aria-labelledby={titleId}
      onKeyDown={onDialogKeyDown}
    >
      <h2 id={titleId} className="sr-only">Model picker</h2>
      <div className="eterx-model-picker-shell">
        <div className="eterx-model-picker-content">
          <section ref={providerListRef} className="eterx-model-picker-providers" aria-label={subscriptionSource ? 'Subscription providers' : 'API providers'}>
            <span id={providerStatusId} className="sr-only">{subscriptionSource ? 'Setup required' : loading ? 'Loading models' : 'No models available'}</span>
            <Tooltip.Provider delayDuration={280} skipDelayDuration={120} disableHoverableContent>
              <div className="eterx-model-picker-rail-scroll" data-menu-scroll-region>
                <div ref={providerRailContentRef} className="eterx-model-picker-rail-inner">
                  {railIndicatorTop !== null && (
                    <div
                      className="eterx-model-picker-rail-indicator"
                      aria-hidden="true"
                      style={{ top: railIndicatorTop }}
                    />
                  )}
                  <div className="eterx-model-picker-rail-slot" data-picker-rail-item="favorites">
                    <ProviderTooltip label="Favorites" visible={isPresent}>
                      <button type="button" className="eterx-model-picker-provider eterx-model-picker-favorites" aria-pressed={showingFavorites}
                        aria-label="Favorites" tabIndex={activeView === 'favorites' ? 0 : -1}
                        onKeyDown={onProviderKeyDown} onClick={() => browseView('favorites')}>
                        <Star className="eterx-model-picker-favorites-icon size-5" aria-hidden="true" />
                      </button>
                    </ProviderTooltip>
                  </div>
                  <div className="eterx-model-picker-rail-divider" aria-hidden="true" />
                  {providers.map(provider => {
                    const active = activeView === provider;
                    const disconnected = !providerConnected(provider);
                    const detail = disconnected ? getSetupHint(provider) : undefined;
                    return (
                      <div key={provider} className="eterx-model-picker-rail-slot" data-picker-rail-item={provider}>
                        <ProviderTooltip label={providerLabels[provider]} detail={detail} visible={isPresent}>
                          <button type="button" className="eterx-model-picker-provider" aria-pressed={!query && active}
                            data-reveal-choice data-disconnected={disconnected || undefined} tabIndex={active ? 0 : -1}
                            aria-label={providerLabels[provider]} aria-describedby={disconnected ? providerStatusId : undefined}
                            onKeyDown={onProviderKeyDown} onClick={() => browseView(provider)}>
                            <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-5" />
                          </button>
                        </ProviderTooltip>
                      </div>
                    );
                  })}
                </div>
              </div>
            </Tooltip.Provider>
          </section>
          <section className="eterx-model-picker-models" aria-label={query ? `Search ${sourceLabel} models` : showingFavorites ? 'Favorite models' : `${heading} models`}>
            <label className="eterx-model-picker-search-wrap">
              <div className="eterx-model-picker-search">
                <Search className="size-4" aria-hidden="true" />
                <input ref={searchRef} data-menu-autofocus className="outline-hidden" aria-label="Search models and providers" placeholder="Search models..."
                  value={search} onKeyDown={onSearchKeyDown} onChange={event => setSearch(event.target.value)} />
                {search && <button type="button" className="eterx-model-picker-clear" onClick={clearSearch} aria-label="Clear model search" title="Clear search">
                  <X className="size-3.5" aria-hidden="true" />
                </button>}
              </div>
            </label>
            <span className="sr-only" role="status">
              {hasChoices ? query ? `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}` : '' : emptyMessage}
            </span>
            <PickerScrollPane key={query ? `results:${source}` : scrollKey} resetKey={query} revealSelection={!query}
              scrollPositions={scrollPositions} scrollKey={scrollKey}>
              {query ? matchingGroups.map(({ provider, models: matches }) => (
                <div key={provider} className="eterx-model-picker-result-group" role="group" aria-label={providerLabels[provider]}>
                  <div className="eterx-model-picker-result-provider" aria-hidden="true">
                    {providerLabels[provider]}
                  </div>
                  {matches.map(renderModel)}
                </div>
              )) : (favoriteModels ?? group?.models)?.map(renderModel)}
              {!hasChoices && (
                <div className="eterx-model-picker-empty" data-setup={Boolean(setupProvider && !waitingForModels) || undefined}>
                  <p className="eterx-model-picker-empty-title" aria-hidden="true">{emptyMessage}</p>
                  {showingFavorites && <p>Star a model to find it here.</p>}
                  {setupProvider && setupNeeded && !waitingForModels && <p>{getSetupHint(setupProvider)}</p>}
                  {setupProvider && openSetup && !waitingForModels && (
                    <button type="button" className="eterx-model-picker-setup-action" onClick={openSetup}
                      aria-label={setupSubscription ? `Open settings for ${providerLabels[setupSubscription]}` : undefined}>
                      {setupSubscription ? 'Open settings' : 'Open API settings'}
                    </button>
                  )}
                </div>
              )}
            </PickerScrollPane>
          </section>
          <section className="eterx-model-picker-settings" aria-label="Model settings">
            <div className="eterx-model-picker-reasoning-wrap">
              <div className="eterx-model-picker-reasoning-header" id={reasoningTitleId}>
                <h3>Thinking Level</h3>
                {activeModelName && <span className="truncate" title={activeModelName}>{activeModelName}</span>}
              </div>
            </div>
            {activeModel && reasoningOptions.length > 0 ? (
              <div className="eterx-model-picker-level-options eterx-model-picker-scroll" data-menu-scroll-region
                role="group" aria-labelledby={reasoningTitleId} onKeyDown={event => {
                  const key = event.key === 'ArrowLeft' ? 'ArrowUp' : event.key === 'ArrowRight' ? 'ArrowDown' : event.key;
                  const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
                  const next = listIndexForKey(key, buttons.indexOf(document.activeElement as HTMLButtonElement), buttons.length);
                  if (next === null) return;
                  event.preventDefault();
                  buttons[(next + buttons.length) % buttons.length]?.focus();
                }}>
                {reasoningOptions.map(option => (
                  <button key={option.id} type="button" aria-pressed={option.id === reasoningLevel}
                    onClick={() => onSelectThinking(activeModel, option.id)}>
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {option.id === reasoningLevel && <Check className="eterx-model-picker-check size-3.5 shrink-0" aria-hidden="true" />}
                  </button>
                ))}
              </div>
            ) : (
              <div className="eterx-model-picker-no-levels">No thinking levels</div>
            )}
          </section>
        </div>
        <div className="eterx-model-picker-footer">
          <div className="eterx-model-picker-segments eterx-model-picker-source" role="group" aria-label="Model source">
            <button type="button" aria-label="Subscriptions" aria-pressed={subscriptionSource} onClick={() => setSource('subscription')}>Sub</button>
            <button type="button" aria-label="API providers" aria-pressed={!subscriptionSource} onClick={() => setSource('api')}>API</button>
          </div>
          {activeModel && fast !== null && (
            <div className="eterx-model-picker-segments eterx-model-picker-speed" role="group" aria-label={`Speed for ${activeModelName}`}>
              <button type="button" aria-pressed={!fast} onClick={() => { if (fast) onChangeFastMode(activeModel, false); }}>Standard</button>
              <button type="button" aria-pressed={fast} onClick={() => { if (!fast) onChangeFastMode(activeModel, true); }}
                title={activeModel.provider === 'openai' ? 'Higher API rates' : 'Uses plan or credits faster'}>
                <Zap className="size-3 shrink-0 fill-current" aria-hidden="true" /> Fast
              </button>
            </div>
          )}
          {permission && <div className="eterx-model-picker-permission">
            <ComposerPermissionSelector permission={permission} variant="model-picker" menuRef={permissionMenuRef} />
          </div>}
        </div>
      </div>
    </AdaptiveMenu>
  );
}
