import { readAntigravityProfiles } from '../agent/antigravity/profiles';
import { readCodexConnectionCount } from '../agent/codex-subscription-runtime';
import { observeNativeProviderAccounts } from '../agent/native-provider/accounts';
import { observeSubscriptionConnections } from './runtime';

export async function observeSubscriptionInventory() {
  observeNativeProviderAccounts();
  const { accounts } = readAntigravityProfiles();
  observeSubscriptionConnections('antigravity', accounts.filter(account => account.connected).length);
  const codex = await readCodexConnectionCount();
  if (codex !== undefined) observeSubscriptionConnections('codex', codex);
}
