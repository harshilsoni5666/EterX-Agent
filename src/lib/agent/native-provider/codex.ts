import { withProviderConnection } from '../../telemetry/runtime';
import type { NativeProviderModel } from '../../native-provider-contract';
import { openCodexSubscriptionSession } from '../codex-subscription-runtime';
import { CodexStartupFailure, runCodexTurn } from './codex-turn';
import { acquireCodexRuntime } from './codex-runtime';
import type { CodexPlan } from './codex-transport';
import type { NativeAdapter, NativeProfile } from './types';

export type CodexSession = {
  binaryPath: string; signal: AbortSignal; plan: CodexPlan;
  started: boolean; toolsActive: boolean;
  beforeModelRequest?: (signal: AbortSignal) => Promise<void>;
};

/** The existing Codex selection, model catalog and encrypted ChatGPT profiles
 * remain authoritative. Direct mode also serves older desktop bridges. */
export async function runWithCodexEngine<T>(
  model: string, signal: AbortSignal | undefined, native: (session: CodexSession) => Promise<T>, direct: () => Promise<T>,
): Promise<T> {
  const lease = await acquireCodexRuntime(model, signal);
  if (!lease) return direct();
  try {
    const plan = await openCodexSubscriptionSession(model, lease.signal);
    lease.signal.throwIfAborted();
    if (plan) {
      const session = { plan, binaryPath: lease.binaryPath, signal: lease.signal, started: false, toolsActive: false };
      try {
        return await native(session);
      } catch (error) {
        // Never replay a dispatched turn, even if a later continuation failed.
        if (session.started || lease.signal.aborted || !(error instanceof CodexStartupFailure)) throw error;
        lease.startupFailed();
      }
    }
  } finally { lease.release(); }
  signal?.throwIfAborted();
  return direct();
}

export function withCodexProfile<T>(session: CodexSession,
  run: (adapter: Pick<NativeAdapter, 'run'>, profile: NativeProfile, models: NativeProviderModel[]) => Promise<T>) {
  const { plan } = session;
  const model = plan.model;
  return withProviderConnection('codex', 'subscription', () => run(
    { run: (_account, turn) => runCodexTurn(session, turn) },
    { id: plan.accountId, method: 'browser', label: 'ChatGPT', binaryPath: session.binaryPath, directory: '' },
    [{ id: model.id, label: model.label, capabilities: ['image-input:' + (model.imageInput === true)] }],
  ));
}
