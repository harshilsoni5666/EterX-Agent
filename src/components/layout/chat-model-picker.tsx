'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { useIsPresent } from 'framer-motion';
import { ArrowUpRight, Check, LoaderCircle, Search, Star, X, Zap } from 'lucide-react';
import { filterModelGroups, groupModelsByProvider } from '../../lib/agent/model-presentation';
import type { MainAgentProvider, MainAgentThinkingLevel, ModelThinkingOption } from '../../lib/agent/model-routing';
import { isAccountModelProvider, MODEL_PROVIDER_ORDER } from '../../lib/agent/model-selector-store';
import { useAntigravity } from '../../lib/antigravity-client';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { setModelFavorite, useModelFavorites } from '../../lib/model-favorites';
import { useNativeProviders } from '../../lib/native-provider-client';
import { isNativeProvider, SUBSCRIPTION_PROVIDER_NAMES, type SubscriptionProvider } from '../../lib/native-provider-contract';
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
const SUBSCRIPTION_PROVIDERS = Object.keys(SUBSCRIPTION_PROVIDER_NAMES) as SubscriptionProvider[];

type ChatModelPickerProps<Model extends PickerModel> = {
  id: string;
  anchorRef: RefObject<HTMLDivElement | null>;
  openBelow: boolean;
  models: Model[];
  loading: boolean;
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
        <Tooltip.Content className="eterx-model-picker-provider-tooltip" side="right" sideOffset={9}
          collisionPadding={12} hideWhenDetached>
          <strong>{label}</strong>
          {detail && <span>{detail}</span>}
        </Tooltip.Content>
      </Tooltip.Portal>}
    </Tooltip.Root>
  );
}

const modelLabelKey = (model: PickerModel) => `${model.provider}:${model.label.toLowerCase()}`;

export function ChatModelPicker<Model extends PickerModel>({
  id, anchorRef, openBelow, models, loading, permission, onOpenApiSettings, onOpenSubscriptionSettings,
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
  const titleId = useId();
  const providerStatusId = useId();
  const reasoningTitleId = useId();
  const isPresent = useIsPresent();

  const catalog = useMemo(() => groupModelsByProvider(models), [models]);
  const catalogProviders = useMemo(() => new Set(catalog.map(item => item.provider)), [catalog]);
  const providerConnected = (provider: MainAgentProvider) => {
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
  };
  const getSetupHint = (provider: MainAgentProvider) => {
    if (!isAccountModelProvider(provider)) return loading ? 'Checking for models…' : 'Configure this provider in API settings.';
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
  const providers: readonly MainAgentProvider[] = subscriptionSource ? SUBSCRIPTION_PROVIDERS
    : [...MODEL_PROVIDER_ORDER].sort((left, right) => Number(catalogProviders.has(right)) - Number(catalogProviders.has(left)));
  const groups = catalog.filter(item => isAccountModelProvider(item.provider) === subscriptionSource && providerConnected(item.provider));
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
  const matchingGroups = query ? filterModelGroups(groups, query, providerLabels) : [];
  const matchCount = matchingGroups.reduce((count, item) => count + item.models.length, 0);
  const browsedView = browsedViews[source];
  const activeView = browsedView === 'favorites' || (browsedView && providers.includes(browsedView)) ? browsedView
    : groups.find(item => item.provider === selectedModel?.provider)?.provider ?? groups[0]?.provider ?? providers[0];
  const provider = activeView === 'favorites' ? null : activeView;
  const group = groups.find(item => item.provider === provider);
  const showingFavorites = !query && activeView === 'favorites';
  const favoriteModels = showingFavorites
    ? groups.flatMap(item => item.models.filter(model => favoriteKeys.has(model.optionKey)))
    : undefined;
  const activeModel = selectedModel && !paused.has(selectedModel.provider) && providerConnected(selectedModel.provider) ? selectedModel : null;
  const reasoningOptions = activeModel ? getThinkingOptions(activeModel) : [];
  const reasoningLevel = activeModel && reasoningOptions.length ? getThinkingLevel(activeModel) : null;
  const fast = activeModel ? getFastMode(activeModel) : null;
  const visibleRows = Math.min(8, catalog.reduce((largest, item) => Math.max(largest, item.models.length), Math.max(4, catalog.length, reasoningOptions.length)));
  const menuHeight = 101 + 42 * visibleRows;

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
    const showModelId = duplicateLabels.has(modelLabelKey(model));
    const modelDescription = showModelId ? `${model.label}, ${model.modelName}` : model.label;
    return (
      <div key={model.optionKey} className="eterx-model-picker-entry" data-selected={isSelected || undefined}>
        <div className="eterx-model-picker-row">
          <button type="button" className="eterx-model-picker-model" aria-pressed={isSelected}
            data-model-choice data-reveal-choice disabled={unavailable} onKeyDown={onModelKeyDown}
            title={unavailable ? `${model.modelName} · Provider temporarily unavailable` : model.modelName} onClick={() => {
              focusTrigger();
              if (query) {
                scrollPositions.current.delete(model.provider);
                scrollPositions.current.delete(`providers:${source}`);
              }
              if (!showingFavorites) onBrowseView(source, model.provider);
              onSelectModel(model);
            }}>
            <ModelProviderIconAsset provider={model.provider} className="eterx-model-provider-icon size-4" />
            <span className="eterx-model-picker-identity">
              <span className="eterx-model-picker-name">
                <span className="truncate">{model.label}</span>
                {unavailable ? <span className="eterx-model-picker-unavailable">Unavailable</span> : <ModelBadges provider={model.provider} modelId={model.modelName} />}
              </span>
              {showModelId && <span className="eterx-model-picker-model-id truncate">{model.modelName}</span>}
            </span>
            {isSelected && <Check className="eterx-model-picker-check size-3.5 shrink-0" aria-hidden="true" />}
          </button>
          <button type="button" className="eterx-model-picker-favorite-toggle" data-favorite-toggle
            aria-label={`Favorite ${modelDescription}`} aria-pressed={isFavorite}
            title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
            onClick={event => toggleFavorite(model.optionKey, event.currentTarget)}>
            <Star className="size-3.5" aria-hidden="true" />
          </button>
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
    ? !setupNeeded && subscriptionCatalogPending(setupSubscription) && !(setupSubscription === 'codex' && codex?.catalogError)
    : loading));
  const openSetup = setupSubscription ? onOpenSubscriptionSettings && (() => onOpenSubscriptionSettings(setupSubscription)) : onOpenApiSettings;
  const sourceLabel = subscriptionSource ? 'subscription' : 'API';
  const emptyMessage = query ? `No matching ${sourceLabel} models`
    : showingFavorites ? `No ${sourceLabel} favorites`
    : waitingForModels ? 'Loading models…'
    : setupNeeded ? `Set up ${heading}` : 'No models available';
  const scrollKey: PickerScrollKey | undefined = query ? undefined : provider ?? `favorites:${source}`;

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
      onKeyDown={onDialogKeyDown}
    >
      <h2 id={titleId} className="sr-only">Model picker</h2>
      <div className="eterx-model-picker-content">
        <section ref={providerListRef} className="eterx-model-picker-providers" aria-label={subscriptionSource ? 'Subscription providers' : 'API providers'}>
          <span id={providerStatusId} className="sr-only">{subscriptionSource ? 'Setup required' : loading ? 'Loading models' : 'No models available'}</span>
          <Tooltip.Provider delayDuration={280} skipDelayDuration={120}>
            <ProviderTooltip label="Favorites" visible={isPresent}>
              <button type="button" className="eterx-model-picker-provider eterx-model-picker-favorites" aria-pressed={showingFavorites}
                aria-label="Favorites" tabIndex={activeView === 'favorites' ? 0 : -1}
                onKeyDown={onProviderKeyDown} onClick={() => browseView('favorites')}>
                <Star className="eterx-model-picker-favorites-icon size-[18px]" aria-hidden="true" />
              </button>
            </ProviderTooltip>
            <PickerScrollPane key={source} resetKey="" revealSelection scrollPositions={scrollPositions} scrollKey={`providers:${source}`}>
              {providers.map(provider => {
                const active = activeView === provider;
                const disconnected = !providerConnected(provider);
                const detail = disconnected ? getSetupHint(provider) : undefined;
                return (
                  <ProviderTooltip key={provider} label={providerLabels[provider]} detail={detail} visible={isPresent}>
                    <button type="button" className="eterx-model-picker-provider" aria-pressed={!query && active}
                      data-reveal-choice data-disconnected={disconnected || undefined} tabIndex={active ? 0 : -1}
                      aria-label={providerLabels[provider]} aria-describedby={disconnected ? providerStatusId : undefined}
                      onKeyDown={onProviderKeyDown} onClick={() => browseView(provider)}>
                      <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-[19px]" />
                    </button>
                  </ProviderTooltip>
                );
              })}
            </PickerScrollPane>
          </Tooltip.Provider>
        </section>
        <section className="eterx-model-picker-models" aria-label={query ? `Search ${sourceLabel} models` : showingFavorites ? 'Favorite models' : `${heading} models`}>
          <div className="eterx-model-picker-search">
            <Search className="size-3.5" aria-hidden="true" />
            <input ref={searchRef} data-menu-autofocus className="outline-hidden" aria-label="Search models and providers" placeholder="Search models…"
              value={search} onKeyDown={onSearchKeyDown} onChange={event => setSearch(event.target.value)} />
            {search && <button type="button" className="eterx-model-picker-clear" onClick={clearSearch} aria-label="Clear model search" title="Clear search">
              <X className="size-3.5" aria-hidden="true" />
            </button>}
          </div>
          <span className="sr-only" role="status">
            {hasChoices ? query ? `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}` : '' : emptyMessage}
          </span>
          <PickerScrollPane key={query ? `results:${source}` : scrollKey} resetKey={`${query}\n${selectedModel?.optionKey ?? ''}`} revealSelection={!query}
            scrollPositions={scrollPositions} scrollKey={scrollKey}>
            {query ? matchingGroups.map(({ provider, models: matches }) => (
              <div key={provider} className="eterx-model-picker-result-group" role="group" aria-label={providerLabels[provider]}>
                <div className="eterx-model-picker-result-provider" aria-hidden="true">
                  <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-3.5" />
                  {providerLabels[provider]}
                </div>
                {matches.map(renderModel)}
              </div>
            )) : (favoriteModels ?? group?.models)?.map(renderModel)}
            {!hasChoices && (
              <div className="eterx-model-picker-empty" data-setup={Boolean(setupProvider) || undefined}>
                {waitingForModels ? <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                  : setupProvider && <div className="eterx-model-picker-setup-icon">
                    <ModelProviderIconAsset provider={setupProvider} className="eterx-model-provider-icon size-5" />
                  </div>}
                <p className="eterx-model-picker-empty-title" aria-hidden="true">{emptyMessage}</p>
                {showingFavorites && <p>Star a model to find it here.</p>}
                {setupProvider && setupNeeded && !waitingForModels && <p>{getSetupHint(setupProvider)}</p>}
                {setupProvider && openSetup && !waitingForModels && (
                  <button type="button" className="eterx-model-picker-setup-action" onClick={openSetup}>
                    {setupSubscription ? `Open ${providerLabels[setupSubscription]} setup` : 'Open API settings'}
                    <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
          </PickerScrollPane>
        </section>
        <section className="eterx-model-picker-settings" aria-label="Model settings">
          {activeModel && reasoningOptions.length > 0 && <>
            <div className="eterx-model-picker-reasoning-header" id={reasoningTitleId}>
              <h3>Reasoning</h3>
              <span className="truncate" title={activeModel.label}>{activeModel.label}</span>
            </div>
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
                  <span>{option.label}</span>
                  {option.id === reasoningLevel && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                </button>
              ))}
            </div>
          </>}
          <div className="eterx-model-picker-settings-controls">
            {activeModel && fast !== null && (
              <div className="eterx-model-picker-segments eterx-model-picker-speed" role="group" aria-label={`Speed for ${activeModel.label}`}>
                <button type="button" aria-pressed={!fast} onClick={() => { if (fast) onChangeFastMode(activeModel, false); }}>Standard</button>
                <button type="button" aria-pressed={fast} onClick={() => { if (!fast) onChangeFastMode(activeModel, true); }}
                  title={activeModel.provider === 'openai' ? 'Higher API rates' : 'Uses plan or credits faster'}>
                  <Zap className="size-3 shrink-0" aria-hidden="true" /> Fast
                </button>
              </div>
            )}
            <div className="eterx-model-picker-settings-bottom">
              {permission && <div className="eterx-model-picker-permission">
                <ComposerPermissionSelector permission={permission} variant="model-picker" menuRef={permissionMenuRef} />
              </div>}
              <div className="eterx-model-picker-segments eterx-model-picker-source" role="group" aria-label="Model source">
                <button type="button" aria-label="Subscriptions" aria-pressed={subscriptionSource} onClick={() => setSource('subscription')}>Sub</button>
                <button type="button" aria-label="API providers" aria-pressed={!subscriptionSource} onClick={() => setSource('api')}>API</button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </AdaptiveMenu>
  );
}
