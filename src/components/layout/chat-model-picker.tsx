'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useIsPresent } from 'framer-motion';
import { Check, ChevronRight, Search, X, Zap } from 'lucide-react';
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

function PickerScrollPane({ resetKey, revealSelection, scrollKey, scrollPositions, onScroll, children }: {
  resetKey: string;
  revealSelection: boolean;
  scrollKey?: PickerScrollKey;
  scrollPositions: RefObject<ModelPickerScrollPositions>;
  onScroll?: () => void;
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
    const selected = revealSelection && list.querySelector<HTMLElement>('[aria-pressed="true"]');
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
      onScroll?.();
    }}>
      <div className="eterx-model-picker-choices">{children}</div>
    </div>
  );
}

export function ChatModelPicker<Model extends PickerModel>({
  anchorRef, openBelow, models, loading, onOpenApiSettings, onOpenSubscriptionSettings, onOpenClaudeCodeSettings,
  selectedModel, browsedProvider, onBrowseProvider, scrollPositions,
  providerLabels, getThinkingOptions, getThinkingLevel, getFastMode,
  onSelectModel, onSelectThinking, onChangeFastMode, onClose,
}: ChatModelPickerProps<Model>) {
  const paused = usePausedProviders();
  const [search, setSearch] = useState('');
  const [thinkingAnchor, setThinkingAnchor] = useState<{ key: string; button: HTMLButtonElement } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const thinkingRef = useRef<HTMLDivElement>(null);
  const dismissTimer = useRef<number>(undefined);
  const thinkingMenuId = useId();
  const isPresent = useIsPresent();

  const groups = useMemo(() => groupModelsByProvider(models), [models]);
  const query = search.trim();
  const matchingGroups = useMemo(() => filterModelGroups(groups, query, providerLabels), [groups, query, providerLabels]);
  const matchCount = matchingGroups.reduce((count, item) => count + item.models.length, 0);
  const group = groups.find(item => item.provider === (browsedProvider ?? selectedModel?.provider)) ?? groups[0];
  const visibleGroups = query ? matchingGroups : group ? [group] : [];
  const thinkingModel = thinkingAnchor && visibleGroups.flatMap(item => item.models).find(model => model.optionKey === thinkingAnchor.key);
  const thinkingOptions = thinkingModel ? getThinkingOptions(thinkingModel) : [];
  const selectedThinkingLevel = thinkingModel ? getThinkingLevel(thinkingModel) : null;
  const openThinking = isPresent && Boolean(thinkingOptions.length);
  const visibleRows = Math.min(7, Math.max(3, groups.length, ...groups.map(item => item.models.length)));
  const menuHeight = 112 + 34 * visibleRows;

  const cancelDismiss = () => window.clearTimeout(dismissTimer.current);
  const closeThinking = (restoreFocus = false) => {
    cancelDismiss();
    if (restoreFocus) thinkingAnchor?.button.focus({ preventScroll: true });
    setThinkingAnchor(null);
  };
  const scheduleDismiss = () => {
    cancelDismiss();
    dismissTimer.current = window.setTimeout(() => {
      if (!thinkingRef.current?.contains(document.activeElement)) setThinkingAnchor(null);
    }, 180);
  };

  useEffect(() => () => window.clearTimeout(dismissTimer.current), []);

  useEffect(() => {
    if (!isPresent) return;
    const handlePointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if ([anchorRef.current, menuRef.current, thinkingRef.current].some(node => node && path.includes(node))) return;
      onClose();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      onClose();
      anchorRef.current?.querySelector('button')?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [anchorRef, isPresent, onClose]);

  useLayoutEffect(() => {
    const menu = thinkingRef.current;
    const picker = menuRef.current;
    const row = thinkingAnchor?.button.parentElement;
    if (!openThinking || !menu || !picker || !row) return;
    const viewport = window.visualViewport;
    const position = () => {
      const margin = 12;
      const gap = 4;
      const leftEdge = (viewport?.offsetLeft ?? 0) + margin;
      const topEdge = (viewport?.offsetTop ?? 0) + margin;
      const rightEdge = leftEdge + (viewport?.width ?? document.documentElement.clientWidth) - margin * 2;
      const bottomEdge = topEdge + (viewport?.height ?? document.documentElement.clientHeight) - margin * 2;
      const scale = menu.currentCSSZoom || 1;
      menu.style.visibility = window.getComputedStyle(picker).visibility;
      menu.style.setProperty('--thinking-max-height', `${Math.max(0, bottomEdge - topEdge) / scale}px`);
      const { width, height } = menu.getBoundingClientRect();
      const rowBounds = row.getBoundingClientRect();
      const pickerBounds = picker.getBoundingClientRect();
      const roomOnRight = rightEdge - pickerBounds.right >= width + gap;
      const preferredLeft = roomOnRight ? pickerBounds.right + gap : rowBounds.right - width;
      const rowEdge = rowBounds.bottom + height <= bottomEdge ? rowBounds.bottom : rowBounds.top - height;
      const preferredTop = roomOnRight ? rowBounds.top : rowEdge;
      const left = Math.max(leftEdge, Math.min(preferredLeft, rightEdge - width));
      const top = Math.max(topEdge, Math.min(preferredTop, bottomEdge - height));
      menu.style.left = `${left / scale}px`;
      menu.style.top = `${top / scale}px`;
    };
    position();
    const observer = new MutationObserver(position);
    observer.observe(picker, { attributeFilter: ['style'] });
    window.addEventListener('resize', position);
    viewport?.addEventListener('resize', position);
    viewport?.addEventListener('scroll', position);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      viewport?.removeEventListener('resize', position);
      viewport?.removeEventListener('scroll', position);
    };
  }, [openThinking, thinkingAnchor, thinkingOptions.length]);

  const openFor = (key: string, button: HTMLButtonElement) => {
    cancelDismiss();
    setThinkingAnchor(current => current?.button === button ? current : { key, button });
  };
  const focusThinking = () => {
    const menu = thinkingRef.current;
    const target = menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? menu?.querySelector('button');
    target?.focus({ preventScroll: true });
  };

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
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = modelButtons();
    const current = buttons.indexOf(event.currentTarget);
    if (event.key === 'ArrowUp' && current === 0) {
      searchRef.current?.focus({ preventScroll: true });
      return;
    }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : current + (event.key === 'ArrowDown' ? 1 : -1);
    buttons[next]?.focus();
  };

  const renderModel = (model: Model) => {
    const unavailable = paused.has(model.provider);
    const options = getThinkingOptions(model);
    const fast = getFastMode(model);
    const level = options.length ? options.find(option => option.id === getThinkingLevel(model)) : undefined;
    const expanded = openThinking && thinkingAnchor?.key === model.optionKey;
    return (
      <div key={model.optionKey} className="eterx-model-picker-row" data-thinking-open={expanded || undefined} onMouseLeave={scheduleDismiss}>
        <button type="button" className="eterx-model-picker-model" aria-pressed={model.optionKey === selectedModel?.optionKey}
          data-model-choice disabled={unavailable} onKeyDown={onModelKeyDown}
          title={unavailable ? 'Provider temporarily unavailable' : model.modelName} onClick={() => {
            anchorRef.current?.querySelector('button')?.focus({ preventScroll: true });
            if (query) {
              scrollPositions.current.delete(model.provider);
              scrollPositions.current.delete('providers');
            }
            onBrowseProvider(model.provider);
            onSelectModel(model);
          }}>
          <span className="eterx-model-name-with-badges">
            <span className="truncate">{model.label}</span>
            {unavailable ? <span className="eterx-model-badge">Unavailable</span> : <ModelBadges provider={model.provider} modelId={model.modelName} />}
          </span>
        </button>
        {!unavailable && fast !== null && (
          <button type="button" className="eterx-model-picker-fast"
            aria-label={`Fast mode for ${model.label}`} aria-pressed={fast}
            title={`Fast ${fast ? 'on' : 'off'} · ${model.provider === 'openai' ? 'Higher API rates' : 'Uses plan or credits faster'}`}
            onClick={() => { closeThinking(); onChangeFastMode(model, !fast); }}>
            <Zap className="size-3.5" aria-hidden="true" />
          </button>
        )}
        {!unavailable && options.length > 0 && (
          <button type="button" className="eterx-model-picker-thinking-trigger"
            aria-label={`Thinking level for ${model.label}${level ? `, current level ${level.label}` : ''}`}
            aria-haspopup="menu" aria-expanded={expanded} aria-controls={expanded ? thinkingMenuId : undefined}
            onClick={event => {
              openFor(model.optionKey, event.currentTarget);
              requestAnimationFrame(focusThinking);
            }}>
            <span>{level?.label}</span>
            <ChevronRight className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      <AdaptiveMenu
        fade
        preferredSide={openBelow ? 'bottom' : 'top'}
        allowFlip={!openBelow}
        heightLimit={menuHeight}
        style={{ height: menuHeight }}
        portalAnchorRef={anchorRef}
        menuRef={menuRef}
        className="eterx-model-menu-popout"
        role="dialog"
        aria-label="Model and thinking settings"
      >
        <div className="eterx-model-menu-title">Model</div>
        <div className="eterx-model-search relative">
          <Search className="pointer-events-none absolute top-1/2 size-3.5 -translate-y-1/2" aria-hidden="true" />
          <input ref={searchRef} className="outline-hidden" aria-label="Search models and providers" placeholder="Search models or providers"
            value={search} onKeyDown={onSearchKeyDown} onChange={event => {
              closeThinking();
              setSearch(event.target.value);
            }} />
          {search && <button type="button" className="eterx-model-search-clear" onClick={clearSearch} aria-label="Clear model search">
            <X className="size-3.5" aria-hidden="true" />
          </button>}
        </div>
        <div className="eterx-model-picker-columns" data-searching={Boolean(query) || undefined}>
          {!query && (
            <section className="eterx-model-picker-pane" aria-label="Providers">
              <div className="eterx-model-picker-heading">Providers</div>
              <PickerScrollPane resetKey="" revealSelection scrollPositions={scrollPositions} scrollKey={groups.length > 0 ? 'providers' : undefined}>
                {groups.map(({ provider }) => (
                  <button key={provider} type="button" className="eterx-model-picker-provider" aria-pressed={group?.provider === provider}
                    title={providerLabels[provider]} onClick={() => {
                      closeThinking();
                      onBrowseProvider(provider);
                    }}>
                    <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-4" />
                    <span className="min-w-0 truncate">{providerLabels[provider]}</span>
                    {group?.provider === provider && <ChevronRight className="ml-auto size-3.5 shrink-0" aria-hidden="true" />}
                  </button>
                ))}
              </PickerScrollPane>
            </section>
          )}
          <section className="eterx-model-picker-pane" aria-label={query ? 'Search results' : group ? `${providerLabels[group.provider]} models` : 'Models'}>
            <div className="eterx-model-picker-heading" role={query && matchCount ? 'status' : undefined}>
              {query ? `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}` : group ? `${providerLabels[group.provider]} models` : 'Models'}
            </div>
            <PickerScrollPane key={query ? 'results' : group?.provider} resetKey={`${query}\n${selectedModel?.optionKey ?? ''}`} revealSelection={!query}
              scrollPositions={scrollPositions} scrollKey={query ? undefined : group?.provider}
              onScroll={() => { if (thinkingAnchor) closeThinking(thinkingRef.current?.contains(document.activeElement)); }}>
              {visibleGroups.length > 0 ? (query ? visibleGroups.map(({ provider, models: matches }) => (
                <div key={provider} className="eterx-model-picker-result-group" role="group" aria-label={providerLabels[provider]}>
                  <div className="eterx-model-picker-result-provider" aria-hidden="true">
                    <ModelProviderIconAsset provider={provider} className="eterx-model-provider-icon size-3.5" />
                    {providerLabels[provider]}
                  </div>
                  {matches.map(renderModel)}
                </div>
              )) : group?.models.map(renderModel)) : (
                <div className="eterx-model-picker-empty">
                  <p role="status">{loading ? 'Loading models…' : query ? 'No matching models' : 'No models available'}</p>
                  {!query && !loading && (onOpenApiSettings || onOpenSubscriptionSettings || onOpenClaudeCodeSettings) && (
                    <div className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-2 text-[var(--composer-menu-ink)]">
                      {onOpenSubscriptionSettings && <button type="button" className="underline underline-offset-2" onClick={onOpenSubscriptionSettings}>
                        Connect Antigravity
                      </button>}
                      {onOpenClaudeCodeSettings && <button type="button" className="underline underline-offset-2" onClick={onOpenClaudeCodeSettings}>
                        Connect Claude Code
                      </button>}
                      {onOpenApiSettings && <button type="button" className="underline underline-offset-2" onClick={onOpenApiSettings}>
                        Open API settings
                      </button>}
                    </div>
                  )}
                </div>
              )}
            </PickerScrollPane>
          </section>
        </div>
      </AdaptiveMenu>
      {openThinking && thinkingModel && createPortal(
        <div ref={thinkingRef} id={thinkingMenuId} className="eterx-model-thinking-popout eterx-model-picker-thinking"
          role="menu" aria-label={`Thinking level for ${thinkingModel.label}`}
          onMouseEnter={cancelDismiss} onMouseLeave={scheduleDismiss}
          onKeyDown={event => {
            if (event.key === 'Escape' || event.key === 'Tab') {
              if (event.key === 'Escape') event.preventDefault();
              closeThinking(true);
            } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
              event.preventDefault();
              const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
              const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
                : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
              buttons[next]?.focus();
            }
          }}>
          {thinkingOptions.map(option => {
            const checked = option.id === selectedThinkingLevel;
            return (
              <button key={option.id} type="button" role="menuitemradio" aria-checked={checked} tabIndex={-1}
                onClick={() => {
                  onSelectThinking(thinkingModel, option.id);
                  closeThinking(true);
                }}>
                {option.label}
                {checked && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
              </button>
            );
          })}
        </div>, document.body)}
    </>
  );
}
