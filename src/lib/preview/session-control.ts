import { PreviewControlOwner, PreviewControlState, PreviewOwnershipError } from './contracts';

export class SessionControlRegistry {
  private readonly states = new Map<string, PreviewControlState>();
  private readonly viewers = new Map<string, string>();
  private readonly changes = new Map<string, AbortController>();

  init(previewId: string, owner: PreviewControlOwner = 'unclaimed', agentSessionId: string | null = null): PreviewControlState {
    const existing = this.states.get(previewId);
    if (existing) return existing;
    const state = { owner, agentSessionId, generation: 1, sinceIso: new Date().toISOString() };
    this.states.set(previewId, state);
    this.changes.set(previewId, new AbortController());
    return state;
  }

  get(previewId: string): PreviewControlState {
    const state = this.states.get(previewId);
    if (!state) throw new PreviewOwnershipError('This browser tab has closed.');
    return state;
  }

  private change(previewId: string, owner: PreviewControlOwner, agentSessionId: string | null): PreviewControlState {
    const next = {
      owner,
      agentSessionId,
      generation: this.get(previewId).generation + 1,
      sinceIso: new Date().toISOString(),
    };
    this.states.set(previewId, next);
    this.changes.get(previewId)?.abort(new PreviewOwnershipError('Control of the preview changed.'));
    this.changes.set(previewId, new AbortController());
    return next;
  }

  takeHumanControl(previewId: string, viewerId: string): PreviewControlState {
    const current = this.get(previewId);
    if (current.owner === 'human') {
      this.assertViewer(previewId, viewerId);
      return current;
    }
    this.viewers.set(previewId, viewerId);
    return this.change(previewId, 'human', null);
  }

  assertViewer(previewId: string, viewerId: string, generation?: number): void {
    if (this.viewers.get(previewId) !== viewerId || (generation !== undefined && this.get(previewId).generation !== generation)) {
      throw new PreviewOwnershipError('Take control of the preview to interact with it.');
    }
  }

  releaseHuman(previewId: string, viewerId: string): PreviewControlState | null {
    if (this.viewers.get(previewId) !== viewerId) return null;
    this.viewers.delete(previewId);
    return this.change(previewId, 'unclaimed', null);
  }

  claimForAgent(previewId: string, agentSessionId: string): PreviewControlState {
    const current = this.get(previewId);
    if (current.owner === 'unclaimed') return this.change(previewId, 'agent', agentSessionId);
    return this.assertAgentGeneration(previewId, agentSessionId);
  }

  assertAgentGeneration(previewId: string, agentSessionId: string, generation?: number): PreviewControlState {
    const current = this.get(previewId);
    if (current.owner === 'human') {
      throw new PreviewOwnershipError('The user has control. Wait for them to release it or open another tab.');
    }
    if (current.owner !== 'agent' || current.agentSessionId !== agentSessionId ||
      (generation !== undefined && current.generation !== generation)) {
      throw new PreviewOwnershipError('Control of this preview changed. Open or select a tab available to this agent.');
    }
    return current;
  }

  releaseAgent(previewId: string, agentSessionId: string): PreviewControlState | null {
    const current = this.states.get(previewId);
    if (current?.owner !== 'agent' || current.agentSessionId !== agentSessionId) return null;
    return this.change(previewId, 'unclaimed', null);
  }

  signal(previewId: string): AbortSignal {
    this.get(previewId);
    return this.changes.get(previewId)!.signal;
  }

  delete(previewId: string): void {
    this.changes.get(previewId)?.abort(new PreviewOwnershipError('This preview tab closed.'));
    this.changes.delete(previewId);
    this.states.delete(previewId);
    this.viewers.delete(previewId);
  }
}
