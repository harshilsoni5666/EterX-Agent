'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, CircleDot, CircleHelp, ExternalLink, GitMerge, GitPullRequest, Link2, Loader2, Plus, RefreshCw, Search, Unlink2, UserRound, X } from 'lucide-react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { mutateDevelopment, useDevelopmentRead } from '../../../lib/development/client';
import { saveConnectorProfile } from '../../../lib/connectors/client';
import { saveDevelopmentLink, sameDevelopmentItem, useDevelopmentLinks } from '../../../lib/development/links';
import { providerEndpoints, providerNames, type DevelopmentContext, type DevelopmentMutation, type DevelopmentResult, type DevelopmentScope, type DevelopmentTarget, type ItemPage, type Provider, type WorkItem } from '../../../lib/development/types';
import { WorkItemListSkeleton } from './skeletons';

export type Confirmation<T> = { title: string; text?: string; input: T };

export function ItemIcon({ item, size = 15 }: { item: WorkItem; size?: number }) {
  const Icon = item.kind === 'issue' ? CircleDot : item.state === 'merged' ? GitMerge : GitPullRequest;
  return <Icon size={size} aria-hidden="true" className={`eterx-dev-state is-${item.state}`} />;
}

export function StatePill({ item }: { item: WorkItem }) {
  return <span className={`eterx-dev-status is-${item.state}`}><ItemIcon item={item} size={13} />{item.status}</span>;
}

export function ProviderLink({ url, label }: { url?: string; label: string }) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  return <a className="eterx-dev-link" href={url} target="_blank" rel="noreferrer" aria-label={label} title={label}><ExternalLink size={14} /></a>;
}

export function ItemMarkdown({ children }: { children: string }) {
  return <div className="eterx-dev-markdown">
    <Markdown skipHtml disallowedElements={['img']} remarkPlugins={[remarkGfm]} components={{
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
    }}>{children}</Markdown>
  </div>;
}

export function dateText(value: string) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
}

export function ReadError({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return <div className="eterx-git-notice is-error" role="alert"><CircleHelp size={15} /><span>{children}</span>{retry && <button type="button" onClick={retry}>Retry</button>}</div>;
}

export function Pending({ children = 'Loading…' }: { children?: ReactNode }) {
  return <div className="eterx-dev-pending" role="status"><Loader2 size={16} className="animate-spin" />{children}</div>;
}

export function AccountForm({ provider, initialApiBase, onSaved, onCancel, showTitle = true }: {
  provider: Provider; initialApiBase?: string; onSaved: () => void; onCancel?: () => void; showTitle?: boolean;
}) {
  const [base, setBase] = useState(initialApiBase || providerEndpoints[provider]);
  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const guard = useRef(false);
  const jira = provider === 'jira';
  const providerName = providerNames[provider];
  return <form className="eterx-git-form eterx-dev-account-form" onSubmit={async event => {
    event.preventDefault();
    if (guard.current) return;
    guard.current = true;
    setBusy(true);
    setError('');
    try {
      const endpoint = new URL(base.trim());
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new Error('Use an HTTPS API URL without credentials, query parameters, or an anchor.');
      }
      await saveConnectorProfile({
        id: provider, baseUrl: endpoint.href.replace(/\/$/, ''), healthPath: '',
        replaceCredentials: true, tokenPrefix: provider === 'linear' ? '' : provider === 'jira' ? 'Basic' : 'Bearer',
        authHeader: 'Authorization',
        credentials: jira ? { email: email.trim(), apiToken: token.trim() } : { token: token.trim() },
      });
      setToken('');
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error && !(reason instanceof TypeError) ? reason.message : 'Check the API endpoint and try again.');
    } finally { setBusy(false); guard.current = false; }
  }}>
    {showTitle && <strong>Connect {providerName}</strong>}
    <p>The account’s permissions control which projects and actions are available.</p>
    <fieldset disabled={busy}>
      <label>{jira ? 'Jira site URL' : 'API base URL'}<input type="url" value={base} onChange={event => setBase(event.target.value)} placeholder={jira ? 'https://your-team.atlassian.net' : providerEndpoints[provider]} required /></label>
      {jira && <label>Atlassian account email<input value={email} onChange={event => setEmail(event.target.value)} type="email" autoComplete="username" required /></label>}
      <label>{provider === 'linear' ? 'Personal API key' : 'API token'}<input type="password" value={token} onChange={event => setToken(event.target.value)} maxLength={10000} autoComplete="off" required /></label>
    </fieldset>
    {error && <ReadError>{error}</ReadError>}
    <div className="eterx-git-form-actions">
      {onCancel && <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>}
      <button type="submit" className="eterx-git-primary" disabled={busy || !token.trim() || !base.trim()}>{busy && <Loader2 size={14} className="animate-spin" />}{busy ? 'Verifying…' : 'Verify and connect'}</button>
    </div>
  </form>;
}

export function RepositoryAccount({ context, refresh }: { context: DevelopmentContext; refresh: () => void }) {
  const [editing, setEditing] = useState(false);
  const { target, account } = context;
  return <>
    <div className="eterx-dev-account">
      <UserRound size={16} aria-hidden="true" />
      <span><strong>{target.project || providerNames[target.provider]}</strong>
        <small>{[target.host, account?.handle || account?.name || (target.connected ? 'Connected account' : 'Account required')].filter(Boolean).join(' · ')}</small>
      </span>
      {target.connected && <button type="button" className="eterx-git-button" onClick={() => setEditing(current => !current)} aria-expanded={editing}>{editing ? 'Close' : 'Account'}</button>}
    </div>
    {context.accountError && <ReadError retry={refresh}>{context.accountError}</ReadError>}
    {(!target.connected || editing) && <AccountForm key={target.provider + ':' + target.apiBase} provider={target.provider} initialApiBase={target.apiBase}
      onSaved={() => { setEditing(false); refresh(); }} onCancel={editing ? () => setEditing(false) : undefined} />}
  </>;
}

export function WorkItemBrowser<T extends WorkItem>({ scope, target, noun, query, active, selected, onSelect, onCreate, version }: {
  scope: DevelopmentScope; target: DevelopmentTarget; noun: string; query: 'issues' | 'pulls'; active: boolean; selected: string; onSelect: (id: string) => void; onCreate: () => void; version: number;
}) {
  const [state, setState] = useState('open');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState(['']);
  useEffect(() => {
    const text = draft.trim();
    if (text === search) return;
    const timer = window.setTimeout(() => { setSearch(text); setPages(['']); }, 450);
    return () => window.clearTimeout(timer);
  }, [draft, search]);
  const page = pages.at(-1) || '';
  const result = useDevelopmentRead<ItemPage<T>>(scope, { action: query, state, search, ...(page ? { cursor: page } : {}), targetKey: target.key, revision: String(version) }, active);
  return <div className="eterx-dev-browser">
    <div className="eterx-dev-controls">
      <form className="eterx-dev-search" role="search" onSubmit={event => { event.preventDefault(); if (draft.trim() !== search) { setPages(['']); setSearch(draft.trim()); } }}>
        <Search size={15} aria-hidden="true" />
        <input type="search" aria-label={`Search ${noun}`} placeholder={`Search ${noun}…`} maxLength={150} value={draft} onChange={event => { setDraft(event.target.value); if (!event.target.value) { setSearch(''); setPages(['']); } }} />
        {draft && (
          <button type="button" className="eterx-dev-search-clear" aria-label={`Clear ${noun} search`} onClick={() => { setDraft(''); setSearch(''); setPages(['']); }}>
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </form>
      <button type="button" className={`eterx-git-icon-button${result.loading ? ' is-spinning' : ''}`} aria-label={`Refresh ${noun}`} disabled={result.loading} onClick={result.refresh}><RefreshCw size={15} /></button>
      <button type="button" className="eterx-git-button" aria-label={`New ${noun.slice(0, -1)}`} onClick={onCreate}><Plus size={15} />New</button>
    </div>
    <div className="eterx-dev-filters" role="group" aria-label={`Filter ${noun} by status`}>
      {(query === 'pulls' ? ['open', 'merged', 'closed', 'all'] : ['open', 'closed', 'all']).map(choice => <button key={choice} type="button" aria-pressed={state === choice} onClick={() => { if (choice !== state) { setState(choice); setPages(['']); } }}>{choice[0].toUpperCase() + choice.slice(1)}</button>)}
      {!!search && <span title={search}>Results for “{search}”</span>}
    </div>
    {result.error && <ReadError retry={result.refresh}>{result.error}</ReadError>}
    {result.loading && !result.data && <WorkItemListSkeleton label={`Loading ${noun}…`} />}
    {result.data?.items.length === 0 && <div className="eterx-dev-empty"><Search size={25} /><strong>No {noun} found</strong><span>{search ? 'Try another search or status.' : 'Choose a different status to see more.'}</span></div>}
    <ul className="eterx-dev-items" aria-label={noun} aria-busy={result.loading}>
      {result.data?.items.map(item => <li key={item.id}>
        <button type="button" className="eterx-dev-item" aria-current={selected === item.id ? 'true' : undefined} onClick={() => onSelect(item.id)}>
          <ItemIcon item={item} />
          <span><strong>{item.title}</strong><small>{[item.label, item.author, dateText(item.updatedAt)].filter(Boolean).join(' · ')}</small></span>
          <small className={`eterx-dev-state is-${item.state}`}>{item.status}</small>
        </button>
      </li>)}
    </ul>
    {(pages.length > 1 || result.data?.next) && <div className="eterx-dev-pager">
      <button type="button" aria-label="Previous page" disabled={pages.length < 2 || result.loading} onClick={() => setPages(value => value.slice(0, -1))}><ChevronLeft size={16} /></button>
      <span>Page {pages.length}</span>
      <button type="button" aria-label="Next page" disabled={!result.data?.next || result.loading} onClick={() => { if (result.data?.next) setPages(value => [...value, result.data!.next!]); }}><ChevronRight size={16} /></button>
    </div>}
  </div>;
}

export function WorkItemReader({ label, listLabel, active, onBack, children }: {
  label: string; listLabel: string; active: boolean; onBack: () => void; children: ReactNode;
}) {
  const reader = useRef<HTMLElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (!active || focused.current || !reader.current) return;
    reader.current.focus({ preventScroll: true });
    focused.current = true;
  }, [active]);

  const goBack = () => {
    const list = reader.current?.parentElement?.querySelector('.eterx-dev-browser');
    const target = list?.querySelector<HTMLElement>('button[aria-current="true"]') || list?.querySelector<HTMLInputElement>('input[type="search"]');
    onBack();
    requestAnimationFrame(() => {
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  };
  return <section ref={reader} className="eterx-dev-reader" aria-label={label} tabIndex={-1}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing ||
          !event.currentTarget.closest('.eterx-git-workspace') || (event.target as HTMLElement).closest('[data-dev-popover]')) return;
      event.preventDefault();
      event.stopPropagation();
      if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"]') || event.currentTarget.querySelector('.eterx-dev-confirm')) {
        event.currentTarget.focus({ preventScroll: true });
        return;
      }
      goBack();
    }}>
    <div className="eterx-dev-reader-nav">
      <button type="button" className="eterx-dev-back" aria-label={'Back to ' + listLabel} onClick={goBack}>
        <ArrowLeft size={16} aria-hidden="true" />{listLabel}
      </button>
      <span>{label}</span>
    </div>
    {children}
  </section>;
}

export function LinkItemButton({ chatId, scope, target, item, onError }: {
  chatId: string | null; scope: DevelopmentScope; target: DevelopmentTarget; item: WorkItem; onError: (error: string) => void;
}) {
  const links = useDevelopmentLinks(chatId);
  const link = { scope, target, item };
  const linked = links.some(existing => sameDevelopmentItem(existing, link));
  const Icon = linked ? Unlink2 : Link2;
  return <button type="button" className="eterx-git-button" disabled={!chatId} title={chatId ? undefined : 'Start a chat to link this item'} onClick={() => {
    try { if (chatId) saveDevelopmentLink(chatId, link, !linked); }
    catch (error) { onError(error instanceof Error ? error.message : 'Could not update the link.'); }
  }}><Icon size={14} />{linked ? 'Unlink from chat' : 'Link to chat'}</button>;
}

export function ConfirmAction<T>({ context, confirmation, busy, onConfirm, onCancel }: {
  context: DevelopmentContext; confirmation: Confirmation<T>; busy: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const id = useId();
  const region = useRef<HTMLElement>(null);
  useEffect(() => { region.current?.focus(); }, []);
  const { target, account } = context;
  return <section ref={region} tabIndex={-1} className="eterx-dev-confirm" aria-labelledby={id} aria-busy={busy}>
    <strong id={id}>{confirmation.title}</strong>
    <p>{providerNames[target.provider]} · {target.project} · {target.host}{account?.handle && ` · ${account.handle}`}</p>
    {confirmation.text && <pre>{confirmation.text}</pre>}
    <div className="eterx-git-form-actions">
      <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      <button type="button" className="eterx-git-primary" disabled={busy} onClick={onConfirm}>{busy && <Loader2 size={14} className="animate-spin" />}{busy ? 'Submitting…' : 'Confirm'}</button>
    </div>
  </section>;
}

export function useConfirmedAction<T extends DevelopmentMutation>(
  scope: DevelopmentScope,
  context: DevelopmentContext,
  onApplied: (result: DevelopmentResult, input: T) => void,
) {
  const [confirmation, setConfirmation] = useState<Confirmation<T> | null>(null);
  const [lastAction, setLastAction] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setErrorState] = useState('');
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const setError = (value: string) => {
    if (!value) setLastAction(undefined);
    setErrorState(value);
  };
  const ask = (value: Confirmation<T>) => {
    if (!pending.current) {
      setErrorState('');
      setLastAction(value.input.action);
      setConfirmation(value);
    }
  };
  const submit = async () => {
    if (!confirmation || pending.current) return;
    pending.current = true;
    setBusy(true);
    setErrorState('');
    setLastAction(confirmation.input.action);
    try {
      const result = await mutateDevelopment(scope, context.target, confirmation.input);
      if (!mounted.current) return;
      setConfirmation(null);
      setLastAction(undefined);
      onApplied(result, confirmation.input);
    } catch (reason) {
      if (mounted.current) {
        setConfirmation(null);
        setErrorState(reason instanceof Error ? reason.message : 'The provider could not complete the action.');
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const prompt = confirmation && (
    <ConfirmAction
      context={context}
      confirmation={confirmation}
      busy={busy}
      onConfirm={() => void submit()}
      onCancel={() => {
        setConfirmation(null);
        if (!error) setLastAction(undefined);
      }}
    />
  );
  return { ask, setError, error, busy, prompt, action: confirmation?.input.action ?? lastAction };
}
