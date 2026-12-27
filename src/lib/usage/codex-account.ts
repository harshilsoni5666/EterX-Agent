import type { ChatGptAccount, ChatGptObservedUsage } from '../chatgpt-subscription-client';
import type { CodexCliUsageSnapshot } from './codex-limits';
import type { ProviderUsageLimitsSnapshot } from './provider-limits';

// Desktop profile IDs are local UUIDs. Only a workspace ID or a unique email
// can associate the independent CLI login with a connected desktop profile.
export function codexUsageAccountId(
  accounts: readonly ChatGptAccount[],
  cli: { accountId?: string | null; email?: string | null } | null | undefined,
): string | undefined {
  const connected = accounts.filter(account => account.status === 'connected');
  const workspace = cli?.accountId?.trim();
  const email = cli?.email?.trim().toLowerCase();
  if (workspace) {
    const matches = connected.filter(account => account.id.endsWith(':' + workspace));
    if (matches.length) return matches.length === 1 ? matches[0].id : undefined;
  }
  if (!email) return;
  const matches = connected.filter(account => account.email?.trim().toLowerCase() === email);
  if (matches.length !== 1 || (workspace && matches[0].id.includes(':'))) return;
  return matches[0].id;
}

export function codexObservedUsage(
  account: ChatGptAccount,
  activeAccountId: string | null | undefined,
  activeUsage: ChatGptObservedUsage | null | undefined,
) {
  if (account.status !== 'connected') return null;
  // A null observation means this profile has no readings. Only legacy
  // snapshots that omit the field may fall back to the active profile.
  if (account.usage !== undefined) return account.usage;
  return account.id === activeAccountId ? activeUsage : null;
}

export function codexAccountLimits(
  account: ChatGptAccount,
  activeAccountId: string | null | undefined,
  activeUsage: ChatGptObservedUsage | null | undefined,
  matchedCli: Pick<Partial<CodexCliUsageSnapshot>, 'planLabel' | 'spendControlReached'> & {
    limits?: ProviderUsageLimitsSnapshot | null;
  } | null | undefined,
) {
  const usage = codexObservedUsage(account, activeAccountId, activeUsage);
  const headers: ProviderUsageLimitsSnapshot | null = usage?.windows?.length
    ? { status: 'ready', checkedAt: usage.observedAt, windows: usage.windows }
    : null;
  const cli = matchedCli?.limits;
  const useCli = cli?.status === 'ready' && cli.windows.length > 0 && (!headers || cli.checkedAt > headers.checkedAt);
  return {
    usage,
    snapshot: useCli ? cli : headers ?? cli ?? null,
    planLabel: (useCli ? matchedCli?.planLabel ?? usage?.planLabel : usage?.planLabel ?? matchedCli?.planLabel) ?? account.planLabel,
    spendControlReached: Boolean(matchedCli?.spendControlReached),
  };
}
