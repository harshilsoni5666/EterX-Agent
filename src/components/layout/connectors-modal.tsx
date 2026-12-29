'use client';
import { useDeferredValue, useState, useEffect, useRef, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import Image from 'next/image';
import { ArrowLeft, ChevronRight, ExternalLink, Link2, Loader2, RefreshCw, Search, X } from 'lucide-react';
import { disconnectConnectorProfile, saveConnectorProfile, useConnectorProfiles, verifyConnectorProfile, type ConnectorProfile } from '../../lib/connectors/client';
import { providers, type Provider } from '../../lib/development/types';
import { AccountForm } from '../chat/workspace-development/shared';
import styles from './connectors-modal.module.css';

// Connector registry logos are local app SVGs in public/icons/connectors.
const connectorLogo = (id: string, label: string) => (
  <Image
    src={`/icons/connectors/${id}.svg`}
    alt={`${label} logo`}
    width={24}
    height={24}
    unoptimized
    className="eterx-connectors-logo-img h-6 w-6 object-contain"
    draggable={false}
  />
);

// ── Connector data ───────────────────────────────────────────
export const CONNECTORS = [
  // Communication
  { id: 'slack', name: 'Slack', desc: 'Send messages, read channels, search workspace', category: 'Communication', logo: connectorLogo('slack', 'Slack'), color: '#4A154B', functional: true },
  { id: 'discord', name: 'Discord', desc: 'Manage servers, send messages, read channels', category: 'Communication', logo: connectorLogo('discord', 'Discord'), color: '#5865F2' },
  { id: 'telegram', name: 'Telegram', desc: 'Send & receive messages, manage bots', category: 'Communication', logo: connectorLogo('telegram', 'Telegram'), color: '#2AABEE' },
  { id: 'whatsapp', name: 'WhatsApp', desc: 'Send messages and manage conversations', category: 'Communication', logo: connectorLogo('whatsapp', 'WhatsApp'), color: '#25D366' },
  { id: 'teams', name: 'Microsoft Teams', desc: 'Chat, meet, and collaborate in Teams', category: 'Communication', logo: connectorLogo('teams', 'Microsoft Teams'), color: '#6264A7' },
  { id: 'zoom', name: 'Zoom', desc: 'Schedule and manage Zoom meetings', category: 'Communication', logo: connectorLogo('zoom', 'Zoom'), color: '#2D8CFF' },
  // Email & Calendar
  { id: 'gmail', name: 'Gmail', desc: 'Read, draft, search, and send emails', category: 'Email & Calendar', logo: connectorLogo('gmail', 'Gmail'), color: '#EA4335' },
  { id: 'outlook_mail', name: 'Outlook Mail', desc: 'Manage Outlook inbox and send emails', category: 'Email & Calendar', logo: connectorLogo('outlook_mail', 'Outlook Mail'), color: '#0078D4' },
  { id: 'google_calendar', name: 'Google Calendar', desc: 'Create and manage events and schedules', category: 'Email & Calendar', logo: connectorLogo('google_calendar', 'Google Calendar'), color: '#4285F4' },
  { id: 'outlook_calendar', name: 'Outlook Calendar', desc: 'View and manage Outlook calendar events', category: 'Email & Calendar', logo: connectorLogo('outlook_calendar', 'Outlook Calendar'), color: '#0078D4' },
  // Dev Tools
  { id: 'github', name: 'GitHub', desc: 'Repos, PRs, issues, and code reviews', category: 'Dev Tools', logo: connectorLogo('github', 'GitHub'), color: '#24292E' },
  { id: 'gitlab', name: 'GitLab', desc: 'Manage repos, pipelines, and merge requests', category: 'Dev Tools', logo: connectorLogo('gitlab', 'GitLab'), color: '#FC6D26' },
  { id: 'jira', name: 'Jira', desc: 'Create and track issues, manage sprints', category: 'Dev Tools', logo: connectorLogo('jira', 'Jira'), color: '#0052CC' },
  { id: 'linear', name: 'Linear', desc: 'Manage issues and track engineering work', category: 'Dev Tools', logo: connectorLogo('linear', 'Linear'), color: '#5E6AD2' },
  { id: 'figma', name: 'Figma', desc: 'Access designs, comments, and prototypes', category: 'Dev Tools', logo: connectorLogo('figma', 'Figma'), color: '#F24E1E' },
  // Productivity
  { id: 'notion', name: 'Notion', desc: 'Read and write pages, databases, and notes', category: 'Productivity', logo: connectorLogo('notion', 'Notion'), color: '#000000' },
  { id: 'trello', name: 'Trello', desc: 'Manage boards, cards, and lists', category: 'Productivity', logo: connectorLogo('trello', 'Trello'), color: '#0052CC' },
  { id: 'asana', name: 'Asana', desc: 'Create and manage tasks and projects', category: 'Productivity', logo: connectorLogo('asana', 'Asana'), color: '#F06A6A' },
  { id: 'clickup', name: 'ClickUp', desc: 'Manage tasks, docs, and workflows', category: 'Productivity', logo: connectorLogo('clickup', 'ClickUp'), color: '#7B68EE' },
  { id: 'monday', name: 'Monday.com', desc: 'Manage boards and track project progress', category: 'Productivity', logo: connectorLogo('monday', 'Monday.com'), color: '#FF3D57' },
  { id: 'airtable', name: 'Airtable', desc: 'Read and write to Airtable bases and tables', category: 'Productivity', logo: connectorLogo('airtable', 'Airtable'), color: '#FCB400' },
  // Cloud Storage
  { id: 'google_drive', name: 'Google Drive', desc: 'Access, create, and share Drive files', category: 'Cloud Storage', logo: connectorLogo('google_drive', 'Google Drive'), color: '#4285F4' },
  { id: 'dropbox', name: 'Dropbox', desc: 'Upload, download, and share files', category: 'Cloud Storage', logo: connectorLogo('dropbox', 'Dropbox'), color: '#0061FF' },
  { id: 'onedrive', name: 'OneDrive', desc: 'Manage and share OneDrive files', category: 'Cloud Storage', logo: connectorLogo('onedrive', 'OneDrive'), color: '#0078D4' },
  // Social & Marketing
  { id: 'twitter', name: 'X / Twitter', desc: 'Post tweets, read timeline, search', category: 'Social', logo: connectorLogo('twitter', 'X'), color: '#000000' },
  { id: 'linkedin', name: 'LinkedIn', desc: 'Post updates and manage your profile', category: 'Social', logo: connectorLogo('linkedin', 'LinkedIn'), color: '#0A66C2' },
  { id: 'instagram', name: 'Instagram', desc: 'Generate and publish posts and stories', category: 'Social', logo: connectorLogo('instagram', 'Instagram'), color: '#E1306C' },
  { id: 'youtube', name: 'YouTube', desc: 'Extract transcripts, manage channel data', category: 'Social', logo: connectorLogo('youtube', 'YouTube'), color: '#FF0000' },
  // Business
  { id: 'hubspot', name: 'HubSpot', desc: 'Manage CRM contacts and deals', category: 'Business', logo: connectorLogo('hubspot', 'HubSpot'), color: '#FF7A59' },
  { id: 'salesforce', name: 'Salesforce', desc: 'Access CRM records and run reports', category: 'Business', logo: connectorLogo('salesforce', 'Salesforce'), color: '#00A1E0' },
  { id: 'stripe', name: 'Stripe', desc: 'Monitor payments and manage subscriptions', category: 'Business', logo: connectorLogo('stripe', 'Stripe'), color: '#6772E5' },
  { id: 'shopify', name: 'Shopify', desc: 'Manage products, orders, and customers', category: 'Business', logo: connectorLogo('shopify', 'Shopify'), color: '#96BF48' },
];

// ── Connector icon helper (used by thought sequence) ─────────
export const getConnectorIcon = (toolName: string): ReactNode | null => {
  const map: Record<string, ReactNode> = {
    github_connector: connectorLogo('github', 'GitHub'),
    gmail_connector: connectorLogo('gmail', 'Gmail'),
  };
  return map[toolName] || null;
};
// ── Main Modal ───────────────────────────────────────────────
type Connector = typeof CONNECTORS[number];
const isDevelopmentProvider = (id: string): id is Provider => providers.some(provider => provider === id);

function profileHost(profile?: ConnectorProfile) {
  try { return profile?.baseUrl ? new URL(profile.baseUrl).host : ''; }
  catch { return ''; }
}

function startSlackOAuth() {
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', process.env.NEXT_PUBLIC_SLACK_CLIENT_ID || '10978886718263.11022632946720');
  url.searchParams.set('redirect_uri', 'http://localhost:3000/api/auth/callback/slack');
  url.searchParams.set('user_scope', 'channels:read,channels:history,chat:write,users:read,files:write,reactions:write,im:read,im:write,im:history,groups:read,groups:history');
  const desktop = (window as typeof window & { electronAPI?: { openExternal: (url: string) => void } }).electronAPI;
  if (desktop?.openExternal) desktop.openExternal(url.href);
  else window.open(url.href, 'slack_oauth', 'noopener,width=620,height=700');
}

export function ConnectorStatus({ profile }: { profile?: ConnectorProfile }) {
  const state = profile?.connected ? 'connected' : profile?.lastError ? 'attention' : 'disconnected';
  return <small className={styles.status} data-state={state}><i aria-hidden="true" />
    {state === 'connected' ? 'Connected' : state === 'attention' ? 'Needs attention' : 'Not connected'}
  </small>;
}

function GenericSetup({ connector, profile, defaults, onSaved, onCancel }: {
  connector: Connector; profile?: ConnectorProfile; defaults?: { baseUrl: string; healthPath: string }; onSaved: () => void; onCancel?: () => void;
}) {
  const [base, setBase] = useState(profile?.baseUrl || defaults?.baseUrl || '');
  const [credential, setCredential] = useState('');
  const [health, setHealth] = useState(profile?.healthPath || defaults?.healthPath || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const guard = useRef(false);
  return <form className={styles.genericSetup} onSubmit={async event => {
    event.preventDefault();
    if (guard.current) return;
    guard.current = true;
    setBusy(true);
    setError('');
    try {
      const endpoint = new URL(base.trim());
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Enter an HTTPS API endpoint without credentials or query parameters.');
      if (health && !health.trim().startsWith('/')) throw new Error('The verification path should start with /. Use a path on this API.');
      await saveConnectorProfile({
        id: connector.id, baseUrl: endpoint.href.replace(/\/$/, ''), healthPath: health.trim(),
        replaceCredentials: true, credentials: credential.trim() ? { token: credential.trim() } : {},
      });
      setCredential('');
      onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not verify this connection.'); }
    finally { guard.current = false; setBusy(false); }
  }}>
    <fieldset disabled={busy}>
      <label>API base URL<input type="url" required value={base} onChange={event => setBase(event.target.value)} placeholder="https://api.example.com" /></label>
      <label>API token<input type="password" value={credential} onChange={event => setCredential(event.target.value)} autoComplete="off" maxLength={10_000} /></label>
      <label>Verification path<input value={health} onChange={event => setHealth(event.target.value)} placeholder="/user or /v1/me" maxLength={2048} /></label>
    </fieldset>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <div className={styles.actions}>
      {onCancel && <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>}
      <button type="submit" className={styles.primary} disabled={busy || !base.trim()}>{busy && <Loader2 size={14} className="animate-spin" />}{busy ? 'Verifying…' : 'Verify and connect'}</button>
    </div>
  </form>;
}

function ConnectorDetails({ connector, profile, defaults, onRefresh }: {
  connector: Connector; profile?: ConnectorProfile; defaults?: { baseUrl: string; healthPath: string }; onRefresh: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
  const native = connector.id === 'slack' && (!profile || profile.kind !== 'rest');
  const showForm = !native && (editing || !profile);
  const run = async (action: 'verify' | 'disconnect') => {
    if (busy) return;
    setBusy(action);
    setFeedback(undefined);
    try {
      if (action === 'verify') await verifyConnectorProfile(connector.id);
      else await disconnectConnectorProfile(connector.id);
      setConfirm(false);
      setEditing(false);
      setFeedback({ error: false, text: action === 'verify' ? 'Connection verified.' : 'Connection removed.' });
    } catch (error) {
      setFeedback({ error: true, text: error instanceof Error ? error.message : 'Could not update this connection.' });
    } finally { setBusy(''); }
  };
  const updated = () => {
    setEditing(false);
    setFeedback({ error: false, text: 'Connection verified.' });
    onRefresh();
  };
  const identity = profile?.identity?.handle || profile?.identity?.name;
  return <div className={styles.detail}>
    <div className={styles.detailCard}>
      <span className={styles.logo}>{connector.logo}</span>
      <span><strong>{connector.name}</strong><small>{connector.desc}</small></span>
      <ConnectorStatus profile={profile} />
    </div>
    {profile && <dl className={styles.profileFacts}>
      {identity && <div><dt>Account</dt><dd>{identity}</dd></div>}
      {profileHost(profile) && <div><dt>API host</dt><dd>{profileHost(profile)}</dd></div>}
      {profile.lastCheckedAt && <div><dt>Last checked</dt><dd>{new Date(profile.lastCheckedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</dd></div>}
    </dl>}
    {profile?.lastError && <p className={styles.error} role="alert">{profile.lastError}</p>}
    {feedback && <p className={feedback.error ? styles.error : styles.feedback} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
    {!showForm && <div className={styles.actions}>
      {native && !profile?.connected && <button type="button" className={styles.primary} onClick={() => {
        startSlackOAuth(); setFeedback({ error: false, text: 'Complete sign-in in Slack, then refresh this connection.' });
      }}>Connect Slack <ExternalLink size={14} /></button>}
      {native && <button type="button" onClick={onRefresh}><RefreshCw size={14} />Refresh</button>}
      {profile?.kind === 'rest' && <button type="button" onClick={() => void run('verify')} disabled={Boolean(busy) || confirm}><RefreshCw size={14} className={busy === 'verify' ? 'animate-spin' : ''} />Verify</button>}
      {profile && !native && <button type="button" onClick={() => { setConfirm(false); setEditing(true); }} disabled={Boolean(busy)}>Replace credential</button>}
      {profile && <button type="button" className={styles.danger} onClick={() => setConfirm(true)} disabled={Boolean(busy) || confirm}>Disconnect</button>}
    </div>}
    {confirm && <div className={styles.confirm}>
      <p>Remove the saved {connector.name} connection from EterX?</p>
      <div className={styles.actions}>
        <button type="button" onClick={() => setConfirm(false)} disabled={Boolean(busy)}>Cancel</button>
        <button type="button" className={styles.danger} disabled={Boolean(busy)} onClick={() => void run('disconnect')}>{busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect'}</button>
      </div>
    </div>}
    {showForm && (isDevelopmentProvider(connector.id) ? <div className={styles.accountForm}>
      <div className="eterx-git"><AccountForm provider={connector.id} initialApiBase={profile?.baseUrl || defaults?.baseUrl}
        showTitle={false} onSaved={updated} onCancel={editing ? () => setEditing(false) : undefined} /></div>
    </div> : <GenericSetup connector={connector} profile={profile} defaults={defaults} onSaved={updated} onCancel={editing ? () => setEditing(false) : undefined} />)}
  </div>;
}

export function ConnectorsModal({ open, onClose, initialConnectorId }: { open: boolean; onClose: () => void; initialConnectorId?: string }) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('All');
  const [selected, setSelected] = useState(initialConnectorId || '');
  const deferred = useDeferredValue(search.trim().toLowerCase());
  const catalog = useConnectorProfiles(open);
  const connector = CONNECTORS.find(item => item.id === selected);
  const connectedCount = Object.values(catalog.connectors).filter(item => item.connected).length;
  const categories = ['All', 'Connected', ...new Set(CONNECTORS.map(item => item.category))];
  const visible = CONNECTORS.filter(item => (
    category === 'All' || (category === 'Connected' ? catalog.connectors[item.id]?.connected : category === item.category)
  ) && (!deferred || (item.name + ' ' + item.desc).toLowerCase().includes(deferred)));
  useEffect(() => {
    if (open) { setSelected(initialConnectorId || ''); setSearch(''); setCategory('All'); }
  }, [open, initialConnectorId]);
  const initialLoad = catalog.loading && !Object.keys(catalog.defaults).length;
  return <Dialog.Root open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className={styles.overlay} />
      <Dialog.Content data-connectors-dialog data-settings-floating="true" className={styles.panel}>
        <header className={styles.header}>
          {connector && <button type="button" className={styles.icon} aria-label="Back to connectors" onClick={() => setSelected('')}><ArrowLeft size={18} /></button>}
          <div><Dialog.Title>{connector ? connector.name : 'Connectors'}</Dialog.Title>
            <Dialog.Description>{connector ? 'Manage access for this service.' : `${connectedCount} connected · Choose a service to manage access.`}</Dialog.Description></div>
          <Dialog.Close className={styles.icon} aria-label="Close connectors"><X size={19} /></Dialog.Close>
        </header>
        {catalog.error && <div className={styles.loadError} role="alert">{catalog.error}<button type="button" onClick={catalog.refresh}>Retry</button></div>}
        {initialLoad && <p className={styles.empty} role="status"><Loader2 size={15} className="animate-spin" />Loading connections…</p>}
        {!initialLoad && (connector ? <ConnectorDetails key={connector.id} connector={connector} profile={catalog.connectors[connector.id]} defaults={catalog.defaults[connector.id]} onRefresh={catalog.refresh} />
          : <div className={styles.catalog}>
            <label className={styles.search}><Search size={16} /><input value={search} type="search" onChange={event => setSearch(event.target.value)} placeholder="Search connectors…" aria-label="Search connectors" /></label>
            <div className={styles.filters} role="group" aria-label="Connector categories">{categories.map(name => <button key={name} type="button" aria-pressed={category === name}
              onClick={() => setCategory(name)}>{name}</button>)}</div>
            {!visible.length && <div className={styles.empty}><Link2 size={24} />{category === 'Connected' && !deferred ? 'No connected services' : 'No connectors match this search'}</div>}
            <div className={styles.grid}>{visible.map(item => {
              const profile = catalog.connectors[item.id];
              return <button className={styles.card} key={item.id} type="button" onClick={() => setSelected(item.id)}>
                <span className={styles.logo}>{item.logo}</span><span className={styles.cardLabel}><strong>{item.name}</strong><small>{item.desc}</small><ConnectorStatus profile={profile} /></span><ChevronRight size={15} />
              </button>;
            })}</div>
          </div>)}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
