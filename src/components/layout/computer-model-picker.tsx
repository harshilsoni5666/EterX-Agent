'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Cpu,
  FileText,
  KeyRound,
  RefreshCw,
  ScanEye,
  Search,
  ShieldCheck,
  Video,
  Zap,
} from 'lucide-react';
import { type DesktopChoice, useComputerConnections } from './use-computer-connections';
import styles from './computer-model-picker.module.css';

type Connection = ReturnType<typeof useComputerConnections>;
type GroupName = 'All' | 'Live video' | 'Realtime' | 'Subscriptions' | 'Local models' | 'API models';

const inputLabels = {
  video: 'Live video',
  realtime: 'Realtime images',
  images: 'Screenshots',
  text: 'Screen text',
} as const;

const badgeLabels = {
  video: 'Video',
  realtime: 'Realtime',
  images: 'Vision',
  text: 'OCR',
} as const;

const groups = ['Live video', 'Realtime', 'Subscriptions', 'Local models', 'API models'] as const;
const groupLabels: Record<Exclude<GroupName, 'All'>, string> = {
  'Live video': 'Live video',
  Realtime: 'Realtime',
  Subscriptions: 'Subscriptions',
  'Local models': 'Local',
  'API models': 'API',
};

const groupIcons = {
  'Live video': Video,
  Realtime: Zap,
  Subscriptions: ShieldCheck,
  'Local models': Cpu,
  'API models': KeyRound,
} as const;

const valueFor = (choice: DesktopChoice) => (choice.input === 'text' ? 'text:' + choice.key : choice.key);

export function BarModelPicker({ selection, onChange }: { selection: string; onChange: (value: string) => void }) {
  const connection = useComputerConnections(true, selection, false);
  return <ComputerModelPicker connection={connection} onChange={onChange} inline />;
}

export function ComputerModelPicker({
  connection,
  onChange,
  disabled,
  liveSelection,
  inline = false,
}: {
  connection: Connection;
  onChange: (model: string) => void;
  disabled?: boolean;
  liveSelection?: string;
  inline?: boolean;
}) {
  const { current, choices, input, chat } = connection;
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<GroupName>('All');
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const counts = useMemo(() => {
    const map: Record<Exclude<GroupName, 'All'>, number> = {
      'Live video': 0,
      Realtime: 0,
      Subscriptions: 0,
      'Local models': 0,
      'API models': 0,
    };
    for (const item of choices) {
      if (item.key === 'auto') continue;
      if (item.group in map) map[item.group as Exclude<GroupName, 'All'>] += 1;
    }
    return map;
  }, [choices]);

  const availableGroups = useMemo(
    () => groups.filter(group => counts[group] > 0),
    [counts],
  );

  const effectiveGroup: GroupName =
    activeGroup !== 'All' && !availableGroups.includes(activeGroup) ? 'All' : activeGroup;

  const filtered = useMemo(() => {
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return choices.filter(item => {
      if (effectiveGroup !== 'All' && item.group !== effectiveGroup) return false;
      if (!words.length) return true;
      const content = [item.name, item.provider, item.group, item.key, inputLabels[item.input], badgeLabels[item.input]]
        .join(' ')
        .toLowerCase();
      return words.every(word => content.includes(word));
    });
  }, [choices, effectiveGroup, query]);

  const bestVideo = useMemo(
    () => choices.find(item => item.key === 'auto' && item.input === 'video')
      || choices.find(item => item.input === 'video'),
    [choices],
  );

  const recommendedFallback = useMemo(() => {
    if (chat && !chat.textOnly) return chat;
    return choices.find(item => item.group === 'Realtime')
      || choices.find(item => item.group === 'Subscriptions' && !item.textOnly)
      || choices.find(item => item.group === 'API models' && !item.textOnly)
      || choices.find(item => item.group === 'Local models' && !item.textOnly)
      || choices.find(item => item.group === 'Subscriptions')
      || choices[0];
  }, [chat, choices]);

  const liveAgent = choices.find(option => option.key === liveSelection);

  useEffect(() => {
    if (disabled) setOpen(false);
    else if (open) search.current?.focus();
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const measureAndOpen = (group: GroupName = 'All') => {
    if (inline) {
      setOpenUp(false);
    } else {
      const rect = trigger.current?.getBoundingClientRect();
      setOpenUp(Boolean(rect && window.innerHeight - rect.bottom < 320 && rect.top > 320));
    }
    setActiveGroup(group);
    setOpen(true);
  };

  const close = () => {
    setOpen(false);
    setQuery('');
    trigger.current?.focus();
  };

  const toggleOpen = () => {
    if (open) close();
    else measureAndOpen('All');
  };

  const openGroup = (group: Exclude<GroupName, 'All'>) => {
    if (open && effectiveGroup === group) {
      close();
      return;
    }
    measureAndOpen(group);
  };

  const choose = (item: DesktopChoice) => {
    if (item.key !== current?.key) onChange(valueFor(item));
    close();
  };

  const Icon = input === 'video' || input === 'realtime' ? Video : input === 'text' ? FileText : ScanEye;
  const showInput = current && (input === 'images' || input === 'text');
  const showFallbackBar = !disabled && !current && !connection.loading && recommendedFallback;

  return (
    <div ref={root} className={styles.root}>
      <div className={styles.anchor}>
        <div className={styles.row} data-open={open}>
          <button
            type="button"
            ref={trigger}
            className={styles.trigger}
            disabled={disabled}
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            onClick={toggleOpen}
          >
            <span className={styles.iconChip} data-kind={input || current?.input || 'images'}>
              <Icon size={15} aria-hidden />
            </span>
            <span className={styles.triggerText}>
              <small>
                {current ? current.provider + ' · ' + inputLabels[input || current.input] : 'Computer Use model'}
              </small>
              <strong>
                {current?.name || connection.savedName || (connection.loading ? 'Loading models…' : 'Choose a model')}
              </strong>
            </span>
            {current && (
              <span className={styles.triggerBadge} data-kind={input || current.input}>
                {badgeLabels[input || current.input]}
              </span>
            )}
            <ChevronDown size={14} className={styles.chevron} aria-hidden />
          </button>
          <button
            type="button"
            className={styles.refresh}
            onClick={connection.refresh}
            disabled={disabled}
            aria-label="Refresh computer models"
            title="Refresh computer models"
          >
            <RefreshCw size={14} className={connection.discovering ? styles.spin : undefined} />
          </button>
        </div>

        {open && (
          <div
            id={listId}
            data-open-up={openUp}
            data-inline={inline}
            className={styles.catalog}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close();
                return;
              }
              if (event.key === 'Enter' && event.target === search.current) {
                event.preventDefault();
                list.current?.querySelector<HTMLButtonElement>('button')?.click();
              }
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
              event.preventDefault();
              const items = Array.from(list.current?.querySelectorAll('button') || []);
              const index = items.indexOf(event.target as HTMLButtonElement);
              if (event.key === 'ArrowDown') items[index + 1]?.focus();
              else if (index < 0) items.at(-1)?.focus();
              else if (index === 0) search.current?.focus();
              else items[index - 1]?.focus();
            }}
          >
            <label className={styles.search}>
              <Search size={14} aria-hidden />
              <input
                ref={search}
                type="search"
                value={query}
                placeholder="Find a model, provider or capability"
                aria-label="Search computer models"
                onChange={e => setQuery(e.target.value)}
              />
            </label>

            {availableGroups.length > 1 && (
              <div className={styles.tabs} role="tablist" aria-label="Filter model source">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveGroup === 'All'}
                  onClick={() => setActiveGroup('All')}
                >
                  All
                </button>
                {availableGroups.map(group => (
                  <button
                    key={group}
                    type="button"
                    role="tab"
                    aria-selected={effectiveGroup === group}
                    onClick={() => setActiveGroup(group)}
                  >
                    {groupLabels[group]}
                    <span className={styles.tabCount}>{counts[group]}</span>
                  </button>
                ))}
              </div>
            )}

            <div ref={list} className={styles.list}>
              {groups.map(group => {
                const options = filtered.filter(item => item.group === group);
                return options.length > 0 && (
                  <section aria-label={group} key={group}>
                    <h5>{group}</h5>
                    {options.map(option => {
                      const active = option.key === current?.key;
                      return (
                        <button
                          type="button"
                          key={option.key}
                          aria-pressed={active}
                          onClick={() => choose(option)}
                          title={option.provider + ' · ' + option.name + ' · ' + inputLabels[option.input]}
                        >
                          <span className={styles.optionName}>{option.name}</span>
                          <small className={styles.optionProvider}>{option.provider}</small>
                          <span className={styles.badge} data-kind={option.input}>
                            {badgeLabels[option.input]}
                          </span>
                          {active && <Check size={14} className={styles.check} aria-hidden />}
                        </button>
                      );
                    })}
                  </section>
                );
              })}
              {!filtered.length && (
                <p role="status">
                  {connection.discovering
                    ? 'Checking connected models…'
                    : choices.length
                      ? 'No matching models.'
                      : 'Connect a model in API, Subscription or Live Convo settings.'}
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {!disabled && availableGroups.length > 0 && (
        <div className={styles.sourceStrip} role="group" aria-label="Connected model sources">
          {availableGroups.map(group => {
            const GroupIcon = groupIcons[group];
            const isActiveGroup = open && effectiveGroup === group;
            return (
              <button
                key={group}
                type="button"
                className={styles.sourceChip}
                data-kind={group}
                aria-pressed={isActiveGroup}
                onClick={() => openGroup(group)}
              >
                <GroupIcon size={12} aria-hidden />
                <span>{groupLabels[group]}</span>
                <span className={styles.sourceCount}>{counts[group]}</span>
              </button>
            );
          })}
        </div>
      )}

      {showFallbackBar && (
        <div className={styles.fallbackBar} role="status">
          <span>
            {connection.input === 'video'
              ? 'No Gemini Live video model connected yet. Use one of your connected models:'
              : 'Choose one of your connected models:'}
          </span>
          <button
            type="button"
            className={styles.fallbackAction}
            onClick={() => choose(recommendedFallback)}
          >
            Use {recommendedFallback.name}
          </button>
        </div>
      )}

      {!disabled && !open && (bestVideo || chat || liveAgent) && (
        <div className={styles.links}>
          {bestVideo && bestVideo.key !== current?.key && !(current?.input === 'video' && bestVideo.key === 'auto') && (
            <button type="button" title={bestVideo.name} onClick={() => choose(bestVideo)}>
              <Video size={12} aria-hidden />
              Use Live video
            </button>
          )}
          {chat && chat.key !== current?.key && (
            <button type="button" title={chat.name} onClick={() => choose(chat)}>
              Use chat model
            </button>
          )}
          {liveAgent && liveAgent.key !== current?.key && liveAgent.key !== chat?.key && (
            <button type="button" title={liveAgent.name} onClick={() => choose(liveAgent)}>
              Use Live Agent model
            </button>
          )}
        </div>
      )}

      {showInput && (
        <div className={styles.inputs} role="group" aria-label="Screen input">
          <button
            type="button"
            disabled={disabled || current.textOnly}
            aria-pressed={input === 'images'}
            onClick={() => onChange(current.key)}
          >
            <ScanEye size={13} aria-hidden />
            Screenshots
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-pressed={input === 'text'}
            onClick={() => onChange('text:' + current.key)}
          >
            <FileText size={13} aria-hidden />
            Screen text
          </button>
        </div>
      )}

      {current && (
        <p className={styles.hint}>
          {input === 'video'
            ? 'Gemini Live receives video frames as the primary display changes. API charges may apply.'
            : input === 'realtime'
              ? 'OpenAI Realtime receives a screenshot after each step over one connection. API charges may apply.'
              : input === 'text'
                ? 'EterX reads the display locally. The model receives visible text and positions. Unlabeled controls may be missed.'
                : 'The model receives a fresh screenshot after each step. Choose Screen text for models without image support.'}
          {current.group === 'Subscriptions' ? ' Plan limits apply.' : current.group === 'API models' ? ' API charges may apply.' : ''}
        </p>
      )}
    </div>
  );
}
