'use client';

import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Download, LoaderCircle, LogOut, MoreHorizontal, Plus, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { requestNativeProvider, useNativeProviders } from '../../lib/native-provider-client';
import type { NativeProviderRequest } from '../../lib/native-provider-contract';
import { SubscriptionCliSetup } from './subscription-cli-setup';
import {
  SubscriptionAccountControls,
  SubscriptionUsageLimitsCard,
  summarizeAccountHeadroom,
  useSubscriptionAccountView,
  useSubscriptionLimitsData,
} from './subscription-shared-ui';
import {
  getDesktopSubscription, useChatGptSubscription,
  type ChatGptAccount, type ChatGptSwitchMode,
} from '../../lib/chatgpt-subscription-client';
import { IdentityAvatar } from '../ui/identity-avatar';
import { ProviderIconAsset } from '../ui/provider-icon';
import { formatSubscriptionAccountLabel } from '../../lib/subscription-account-label';
import { CHATGPT_USAGE_URL } from '../../lib/usage/provider-limits';
import { codexAccountLimits, codexUsageAccountId } from '../../lib/usage/codex-account';
import settingsPanelStyles from './settings-panel.module.css';
import styles from './subscription-providers.module.css';

const bodyText = styles.bodyText;
const secondary = styles.button;
const primary = styles.primary;
const menuContentClass = settingsPanelStyles.selectMenuPortal;
const menuItem = `flex min-h-8 cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--settings-text)] outline-none transition-colors data-[highlighted]:bg-[var(--settings-surface-hover)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50`;
const warning = 'text-[var(--settings-warning)]';
const accountLabels = {
  connected: 'Signed in',
  disconnected: 'Signed out',
  'consent-required': 'Plan permission needed',
  pending: 'Sign-in incomplete',
};
const busyLabels = {
  switching: 'Switching ChatGPT accounts…',
  disconnecting: 'Signing out of ChatGPT…',
  removing: 'Removing saved account…',
  resetting: 'Resetting saved storage…',
};

type AccountDialog = { kind: 'add' | 'welcome' | 'reset' }
  | { kind: 'connect' | 'disconnect' | 'remove'; account: ChatGptAccount }
  | { kind: 'change' | 'stop'; account: ChatGptAccount; activeWork: number };

function getDialogCopy(dialog: AccountDialog) {
  switch (dialog.kind) {
    case 'add':
      return { title: 'Add a ChatGPT account', description: 'Choose an account and workspace in your browser. Your current account stays active until you switch.' };
    case 'change':
      return {
        title: 'Agents are working',
        description: `There ${dialog.activeWork === 1 ? 'is 1 active run' : `are ${dialog.activeWork} active runs`}. Change & Resume lets current requests finish, then continues work on ${dialog.account.email || dialog.account.label}. Cancel to keep using your current account.`,
      };
    case 'stop':
      return {
        title: 'Stop all running agents?',
        description: `This stops every active run, including work on other providers, before switching to ${dialog.account.email || dialog.account.label}. Stopped runs won’t resume automatically.`,
      };
    case 'connect':
      return {
        title: dialog.account.status === 'pending' ? 'Resume ChatGPT sign-in' : 'Continue with a saved account',
        description: dialog.account.email
          ? `Choose ${dialog.account.email} in your browser to continue.`
          : 'Continue with the saved ChatGPT account in your browser.',
      };
    case 'disconnect':
      return {
        title: 'Sign out of ChatGPT?',
        description: `${dialog.account.email || 'This ChatGPT account'} will stay in your account list so you can reconnect it later.`,
      };
    case 'remove':
      return {
        title: 'Remove saved account?',
        description: `${dialog.account.email || 'This ChatGPT account'} will be removed from this device. You can add the account again through ChatGPT.`,
      };
    case 'welcome':
      return {
        title: 'You’re using your ChatGPT plan',
        description: 'Eligible Codex requests in EterX use your active ChatGPT account’s plan or credits. You can review usage and app limits in ChatGPT settings.',
      };
    case 'reset':
      return {
        title: 'Reset saved ChatGPT storage?',
        description: 'EterX will back up the unreadable accounts file on this device before clearing it, so you can sign in and reconnect right away. Your ChatGPT account and workspace will not be changed.',
      };
  }
}

function ChatGptSignInButton({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={primary} disabled={disabled} onClick={onClick}>
      <ProviderIconAsset provider="codex" color="currentColor" className="size-4" />
      Continue with ChatGPT
    </button>
  );
}

function DisconnectedAccountRow({
  account, disabled, onAction,
}: {
  account: ChatGptAccount;
  disabled: boolean;
  onAction: (kind: 'connect' | 'disconnect' | 'remove') => void;
}) {
  const hasSession = account.status === 'consent-required';
  const fallbackTitle = account.status === 'pending' ? 'Unfinished connection' : 'ChatGPT account';
  const avatarName = account.email || fallbackTitle;
  const planLabel = account.usage?.planLabel ?? account.planLabel ?? null;
  const title = formatSubscriptionAccountLabel({ email: account.email, planLabel, fallback: fallbackTitle });
  const reconnect = account.status === 'pending' ? 'Resume sign-in'
    : account.status === 'consent-required' ? 'Enable plan usage' : 'Reconnect';

  return (
    <li className={styles.accountRow}>
      <div className="flex min-w-0 flex-1 basis-36 items-center gap-2.5">
        <IdentityAvatar identity={account.id} name={avatarName} size={30} />
        <div className="min-w-0">
          <p className={styles.rowTitle} title={title}>{title}</p>
          <p className={`mt-0.5 ${bodyText}`}>{accountLabels[account.status]}</p>
        </div>
      </div>
      <div className="ml-auto flex max-w-full flex-wrap items-center gap-1.5">
        <button type="button" className={secondary} disabled={disabled} onClick={() => onAction('connect')}>{reconnect}</button>
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <button type="button" className={`${secondary} ${styles.iconButton}`} disabled={disabled} aria-label={`Options for ${title}`}>
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={12} data-settings-select-menu="true" className={`${menuContentClass} min-w-44`}>
              {hasSession ? (
                <DropdownMenu.Item className={menuItem} onSelect={() => onAction('disconnect')}>
                  <LogOut className="size-3.5" aria-hidden="true" /> Sign out
                </DropdownMenu.Item>
              ) : (
                <DropdownMenu.Item className={`${menuItem} text-[var(--settings-danger)]`} onSelect={() => onAction('remove')}>
                  <Trash2 className="size-3.5" aria-hidden="true" /> Remove account
                </DropdownMenu.Item>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </li>
  );
}

function CodexRuntimeSettings() {
  const cli = useNativeProviders()?.codexCli;
  const checked = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!cli || checked.current || cli.activity || cli.cliChecked || cli.runningTurns) return;
    checked.current = true;
    void requestNativeProvider({ provider: 'codex', action: 'detect' })
      .then(result => { if (!result?.codexCli) setError('Restart EterX desktop to load the CLI controls.'); })
      .catch(() => setError('Could not check for Codex CLI. Try Find CLI again.'));
  }, [cli]);

  async function perform(request: Omit<NativeProviderRequest, 'provider'>) {
    setError('');
    setSending(true);
    try {
      const result = await requestNativeProvider({ provider: 'codex', ...request });
      if (!result?.codexCli) setError('Restart EterX desktop to load the CLI controls.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update Codex settings.');
    } finally { setSending(false); }
  }
  const installing = cli?.activity === 'installing';
  const busy = sending || Boolean(cli?.activity || cli?.runningTurns);
  const direct = cli?.mode === 'http';
  const installAction = installing
    ? <button type="button" className={secondary} disabled={sending} onClick={() => void perform({ action: 'cancel' })}>Cancel download</button>
    : cli?.cliChecked && (!cli.version || cli.cliUpdateVersion)
      ? cli.canInstallCli
        ? <button type="button" className={primary} disabled={busy} onClick={() => void perform({ action: 'install' })}>
            <Download size={14} aria-hidden="true" />{cli.version ? 'Update CLI' : 'Download CLI'}
          </button>
        : <a className={secondary} href="https://developers.openai.com/codex/cli/" target="_blank" rel="noreferrer">Installation guide</a>
      : null;
  return <section tabIndex={-1} data-settings-search-target="codex-runtime" className={styles.section}>
    <div className={styles.sectionHeader}>
      <div className={styles.sectionCopy}>
        <h4 className={styles.sectionTitle}>Agent runtime</h4>
        <p className={styles.sectionDescription}>{direct
          ? 'Direct uses the ChatGPT connection above. Switch to Auto to use live Codex steering.'
          : cli?.version
            ? 'Codex CLI uses your active ChatGPT account and EterX tools. You can steer a running turn.'
            : 'Auto uses Codex CLI when available and falls back to the direct ChatGPT connection.'}</p>
      </div>
      <div className={styles.runtimeSegment} role="group" aria-label="Codex agent runtime">
        <button type="button" disabled={busy} aria-pressed={!direct} data-settings-shadow={!direct ? 'true' : undefined} className={styles.runtimeSegmentButton}
          onClick={() => void perform({ action: 'switch', codexMode: 'auto' })}>Auto</button>
        <button type="button" disabled={busy} aria-pressed={direct} data-settings-shadow={direct ? 'true' : undefined} className={styles.runtimeSegmentButton}
          onClick={() => void perform({ action: 'switch', codexMode: 'http' })}>Direct</button>
      </div>
    </div>
    <SubscriptionCliSetup name="Codex" version={cli?.version ?? null} executable={cli?.binaryPath ?? ''}
      updateVersion={cli?.cliUpdateVersion} checked={Boolean(cli?.cliChecked || error)} checking={cli?.activity === 'checking-cli'}
      installing={installing} download={cli?.download} disabled={busy} installAction={installAction}
      onFind={() => void perform({ action: 'detect' })}
      onUsePath={binaryPath => void perform({ action: 'binary', binaryPath })} />
    {Boolean(cli?.runningTurns) && <p className={`${styles.sectionBody} ${bodyText}`}>Runtime changes are available when active Codex turns finish. You can still switch accounts above.</p>}
    {(error || cli?.error) && <p role="status" className={`${styles.sectionBody} ${warning}`}>{error || cli?.error}</p>}
  </section>;
}

export function SubscriptionSettings() {
  const desktop = getDesktopSubscription();
  const state = useChatGptSubscription();
  const cliRunning = Boolean(useNativeProviders()?.codexCli?.runningTurns);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState<AccountDialog | null>(null);
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);
  const accounts = useMemo(() => state?.accounts ?? [], [state?.accounts]);
  const available = Boolean(desktop && state?.available);
  const busy = pending || Boolean(state?.authorizing || state?.accountAction);
  const shownDialog = dialog ?? (available && state?.planWelcomePending && !welcomeDismissed ? { kind: 'welcome' } as const : null);
  const dialogCopy = shownDialog && getDialogCopy(shownDialog);
  const isSignInDialog = shownDialog?.kind === 'add' || shownDialog?.kind === 'connect';

  const connectedAccounts = useMemo(
    () => accounts.filter(account => account.status === 'connected'),
    [accounts],
  );
  const disconnectedAccounts = useMemo(
    () => accounts.filter(account => account.status !== 'connected'),
    [accounts],
  );
  const { active, viewed, view } = useSubscriptionAccountView(connectedAccounts, state?.activeAccountId);
  const viewedInUse = cliRunning && viewed?.id === active?.id;
  const connecting = accounts.find(account => account.id === state?.authorizingAccountId);

  const shouldLoadLimits = Boolean(state?.status === 'connected' || connectedAccounts.length > 0);
  const { remote, loading: limitsLoading, now, refreshCodex } =
    useSubscriptionLimitsData(shouldLoadLimits ? 'codex' : null, state?.usage?.observedAt ?? null);

  const cliAccountId = codexUsageAccountId(connectedAccounts, remote?.codex);
  const accountOptions = useMemo(
    () => connectedAccounts.map(account => {
      const limits = codexAccountLimits(account, active?.id, state?.usage, account.id === cliAccountId ? remote?.codex : null);
      const { usage, snapshot } = limits;
      const sharedEmail = account.email && connectedAccounts.some(other =>
        other.id !== account.id && other.email?.toLowerCase() === account.email?.toLowerCase());
      const limitObs = usage && (usage.status === 'plan-limit' || usage.status === 'rate-limited')
        ? {
          kind: usage.status === 'plan-limit' ? 'plan' as const : 'request' as const,
          observedAt: usage.observedAt,
          retryAt: usage.retryAt ?? null,
        }
        : null;
      return {
        id: account.id,
        label: sharedEmail ? `${account.email} · ${account.label}` : account.email || account.label || 'ChatGPT account',
        avatarName: account.email || account.label,
        plan: limits.planLabel,
        description: account.id === active?.id ? 'Active account' : 'Signed in',
        headroom: limits.spendControlReached
          ? { label: 'Spend control reached', tone: 'critical' as const }
          : summarizeAccountHeadroom(snapshot, now, limitObs),
        limits,
      };
    }),
    [active?.id, cliAccountId, connectedAccounts, now, remote?.codex, state?.usage],
  );

  const viewedOption = accountOptions.find(option => option.id === viewed?.id);
  const resolvedLimits = viewedOption?.limits ?? {
    usage: state?.usage,
    snapshot: remote?.codex?.limits,
    planLabel: remote?.codex?.planLabel ?? state?.usage?.planLabel,
    spendControlReached: Boolean(remote?.codex?.spendControlReached),
  };
  const switchTargetValid = (shownDialog?.kind !== 'change' && shownDialog?.kind !== 'stop') ||
    (shownDialog.account.id === viewed?.id && viewed.id !== active?.id);

  async function perform(action: () => Promise<unknown>) {
    setPending(true);
    setActionError('');
    try {
      await action();
    } catch {
      setActionError('The action could not be completed. Try again.');
    } finally {
      setPending(false);
    }
  }

  function closeDialog() {
    if (shownDialog?.kind === 'welcome' && desktop) {
      setWelcomeDismissed(true);
      void perform(desktop.dismissPlanWelcome);
    } else {
      setDialog(null);
    }
  }

  function switchAccount(account: ChatGptAccount, mode: ChatGptSwitchMode = 'idle') {
    if (!desktop || busy || account.id !== viewed?.id || account.id === active?.id) return;
    if (mode !== 'idle') setDialog(null);
    void perform(async () => {
      const result = await desktop.switchAccount(account.id, mode);
      if (!result) throw new Error('Account change was unavailable.');
      if (result.activeWork > 0) setDialog({ kind: 'change', account, activeWork: result.activeWork });
    });
  }

  function confirmDialog() {
    if (!desktop || !shownDialog) return;
    setDialog(null);
    switch (shownDialog.kind) {
      case 'welcome': closeDialog(); break;
      case 'add': void perform(() => desktop.signIn()); break;
      case 'connect': void perform(() => desktop.signIn(shownDialog.account.id)); break;
      case 'disconnect': void perform(() => desktop.disconnect(shownDialog.account.id)); break;
      case 'remove': void perform(() => desktop.removeAccount(shownDialog.account.id)); break;
      case 'change': switchAccount(shownDialog.account, 'resume'); break;
      case 'stop': switchAccount(shownDialog.account, 'stop'); break;
      case 'reset':
        if (desktop.resetStore) void perform(desktop.resetStore);
        break;
    }
  }

  function retryStorage() {
    if (!desktop) return;
    void perform(() => (desktop.retry ? desktop.retry() : desktop.getState()));
  }

  return (
    <div className={styles.sections}>
      <section data-settings-search-target="chatgpt-subscription" tabIndex={-1} className={styles.section}>
        <div className={`${styles.sectionHeader} ${styles.withIcon}`}>
          <span className={styles.sectionIcon}>
            <ProviderIconAsset provider="codex" className="size-5" />
          </span>
          <div className={styles.sectionCopy}>
            <div className={styles.usageTitleRow}>
              <h4 className={styles.sectionTitle}>Codex accounts</h4>
              {available && (
                <span className={styles.sectionStatusPill} data-tone={connectedAccounts.length > 0 ? 'success' : 'neutral'}>
                  {connectedAccounts.length > 0 && <span className={styles.statusDot} aria-hidden="true" />}
                  {connectedAccounts.length > 0 ? 'Connected' : 'Not connected'}
                </span>
              )}
            </div>
            <p className={styles.sectionDescription}>
              {connectedAccounts.length > 0
                ? `${connectedAccounts.length} ${connectedAccounts.length === 1 ? 'account' : 'accounts'} connected`
                : 'Connect your ChatGPT account and workspace.'}
            </p>
          </div>
          {available && desktop && (accounts.length ? (
            <button type="button" className={secondary} disabled={busy} onClick={() => setDialog({ kind: 'add' })}>
              <Plus className="size-3.5" aria-hidden="true" /> Add account
            </button>
          ) : (
            <ChatGptSignInButton disabled={busy} onClick={() => void perform(() => desktop.signIn())} />
          ))}
        </div>

        {!desktop || state?.available === false ? (
          <div className={`${styles.sectionBody} space-y-2.5`}>
            <p className={bodyText} role="status">
              {state?.storageIssue?.message || state?.error || (desktop ? 'ChatGPT sign-in needs access to your system credential store.' : 'Open EterX desktop to connect a ChatGPT plan.')}
            </p>
            {desktop && (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={secondary} disabled={busy} onClick={retryStorage}>
                  {pending || state?.accountAction === 'resetting'
                    ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    : <RefreshCw className="size-3.5" aria-hidden="true" />}
                  Retry
                </button>
                {state?.storageIssue?.canReset && typeof desktop.resetStore === 'function' && (
                  <button type="button" className={primary} disabled={busy} onClick={() => setDialog({ kind: 'reset' })}>
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    Reset &amp; reconnect
                  </button>
                )}
              </div>
            )}
            {actionError && (
              <p className={`text-[12px] leading-relaxed ${warning}`} role="status">{actionError}</p>
            )}
          </div>
        ) : !state ? (
          <p className={`flex items-center gap-2 ${styles.sectionBody} ${bodyText}`} role="status">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> Loading accounts…
          </p>
        ) : (
          <>
            {viewed && (
              <SubscriptionAccountControls
                providerName="ChatGPT"
                activeId={active?.id}
                viewedId={viewed.id}
                options={accountOptions}
                disabled={busy}
                onView={view}
                onActivate={() => switchAccount(viewed)}
                viewedInUse={viewedInUse}
                onReconnect={() => setDialog({ kind: 'connect', account: viewed })}
                onSignOut={() => setDialog({ kind: 'disconnect', account: viewed })}
              />
            )}
            {disconnectedAccounts.length > 0 && (
              <div>
                {viewed && <div className={styles.secondaryAccountHeader}>Needs attention</div>}
                <ul className={styles.list} aria-label="ChatGPT accounts needing attention">
                  {disconnectedAccounts.map(account => (
                    <DisconnectedAccountRow key={account.id} account={account}
                      disabled={busy}
                      onAction={kind => setDialog({ kind, account })} />
                  ))}
                </ul>
              </div>
            )}
            {state.authorizing && (
              <div className={styles.statusRow}>
                <p className={`flex min-w-0 items-center gap-2 ${bodyText}`} role="status">
                  <LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden="true" />
                  {connecting?.email ? `Continue as ${connecting.email} in your browser.` : 'Choose your ChatGPT account and workspace in your browser.'}
                </p>
                <button type="button" className={secondary} disabled={pending || !state.canCancel} onClick={() => void perform(desktop.cancel)}>Cancel</button>
              </div>
            )}
            {state.accountAction && (
              <p className={`flex items-center gap-2 ${styles.sectionBody} ${bodyText}`} role="status">
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> {busyLabels[state.accountAction]}
              </p>
            )}
            {(actionError || state.error) && (
              <p className={`${styles.sectionBody} text-[12px] leading-relaxed ${warning}`} role="status">{actionError || state.error}</p>
            )}
          </>
        )}
      </section>

      {desktop && shouldLoadLimits && (
        <SubscriptionUsageLimitsCard
          key={viewed?.id}
          provider="codex"
          searchTarget="chatgpt-usage"
          accountLabel={viewedOption?.label ?? remote?.codex?.email ?? 'Local OpenAI CLI'}
          planLabel={resolvedLimits.planLabel}
          snapshot={resolvedLimits.snapshot}
          observedUsage={resolvedLimits.usage}
          spendControlReached={resolvedLimits.spendControlReached}
          loading={limitsLoading && !resolvedLimits.snapshot}
          now={now}
          usageUrl={CHATGPT_USAGE_URL}
          usageLinkLabel="ChatGPT usage"
          emptyMessage="Limits appear when this account reports usage or matches the local Codex CLI sign-in."
          onRefresh={!viewed || !remote?.codex || cliAccountId === viewed.id ? refreshCodex : undefined}
        />
      )}

      {desktop && <CodexRuntimeSettings />}

      {desktop && state?.available && state.status === 'connected' && (
        <section data-settings-search-target="chatgpt-models" tabIndex={-1} className={styles.section}>
          <div className={styles.sectionHeader}>
            <div className={styles.sectionCopy}>
              <h4 className={styles.sectionTitle}>Available models</h4>
              <p className={styles.sectionDescription}>
                {state.models.length > 0 ? `${state.models.length} for ${active?.email || active?.label || 'the active ChatGPT account'}` : 'Models for the active ChatGPT account.'}
              </p>
            </div>
            <button type="button" className={secondary} disabled={busy || state.refreshing} onClick={() => void perform(desktop.refreshModels)}>
              <RefreshCw className={`size-3.5 ${state.refreshing ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
            </button>
          </div>
          {state.models.length > 0 ? (
            <ul className={`eterx-scrollbar ${styles.modelGrid}`}>
              {state.models.map(model => (
                <li key={model.id} className={styles.modelGridItem}>
                  <ProviderIconAsset provider="codex" className="size-4 shrink-0" />
                  <div className={styles.modelGridCopy}>
                    <span className={styles.rowTitle} title={model.label}>{model.label}</span>
                    {model.id !== model.label && <span className={styles.modelId} title={model.id}>{model.id}</span>}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className={`${styles.sectionBody} ${bodyText}`} role="status">
              {state.catalogError || (state.refreshing || !state.catalogReady ? 'Loading models…' : 'No models are available for this account.')}
            </p>
          )}
          {state.models.length > 0 && state.catalogError && (
            <p className={`${styles.sectionBody} text-[12px] ${warning}`} role="status">{state.catalogError}</p>
          )}
        </section>
      )}

      {shownDialog && dialogCopy && (
        <Dialog.Root open onOpenChange={open => { if (!open) closeDialog(); }}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[100101] bg-black/45 backdrop-blur-[2px]" />
            <Dialog.Content data-subscription-dialog data-settings-floating="true" className="fixed top-1/2 left-1/2 z-[100102] w-[calc(100%_-_2rem)] max-w-[450px] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-[var(--settings-border-strong)] bg-[var(--settings-menu)] p-5 text-[var(--settings-text)] shadow-[var(--settings-menu-shadow)]">
              <Dialog.Title className="text-[15px] font-semibold">{dialogCopy.title}</Dialog.Title>
              <Dialog.Description className={`mt-2 break-words ${bodyText}`}>{switchTargetValid ? dialogCopy.description : 'The account selection changed. Close this dialog and review the active account.'}</Dialog.Description>
              <div className="mt-5 flex flex-wrap justify-end gap-2">
                {shownDialog.kind !== 'welcome' && (
                  <Dialog.Close asChild><button type="button" className={secondary}>Cancel</button></Dialog.Close>
                )}
                {!switchTargetValid ? null : shownDialog.kind === 'change' ? (
                  <>
                    <button type="button" className={`${secondary} text-[var(--settings-danger)]`} disabled={busy} onClick={() => setDialog({ ...shownDialog, kind: 'stop' })}>Stop all and switch…</button>
                    <button type="button" className={primary} disabled={busy} onClick={confirmDialog}>Change &amp; Resume</button>
                  </>
                ) : shownDialog.kind === 'stop' ? (
                  <button type="button" className={`${secondary} text-[var(--settings-danger)]`} disabled={busy} onClick={confirmDialog}>Stop all and switch</button>
                ) : isSignInDialog ? (
                  <ChatGptSignInButton disabled={busy} onClick={confirmDialog} />
                ) : (
                  <button type="button" className={primary} disabled={pending} onClick={confirmDialog}>
                    {shownDialog.kind === 'welcome' ? 'Got it' : shownDialog.kind === 'disconnect' ? 'Sign out' : shownDialog.kind === 'reset' ? 'Reset & reconnect' : 'Remove'}
                  </button>
                )}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </div>
  );
}
