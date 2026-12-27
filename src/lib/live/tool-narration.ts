import type { LiveAgentActivity } from './agent-live';

/** Speech before a tool result belongs to the work that requested it.
 * Keep one utterance open across overlapping calls, including transcript
 * fragments that arrive after the first call started. */
export class LiveToolNarration {
  private calls = new Set<string>();

  get active() {
    return this.calls.size > 0;
  }

  update(activity: LiveAgentActivity): 'open' | 'closed' | undefined {
    if (activity.kind !== 'tool' && activity.kind !== 'delegation') return;
    if (activity.phase === 'started') {
      const first = !this.active;
      this.calls.add(activity.id);
      if (first) return 'open';
    } else if (activity.phase !== 'running' && this.calls.delete(activity.id) && !this.active) {
      return 'closed';
    }
  }

  reset() {
    // A late result from an interrupted turn cannot close the next utterance.
    this.calls.clear();
  }
}

type LiveWorkRow = {
  type: string;
  isStreaming?: boolean;
  speechIndex?: number;
  answerId?: string;
  text?: string;
  startTime?: number;
  timestamp?: number;
};

/** Each provisional answer can become exactly one work note. Its successor
 * needs a fresh identity even when both updates arrive in the same paint. */
export function liveAnswerId(turnId: string, work: LiveWorkRow[]): string {
  const index = work.findLast(row => row.speechIndex != null)?.speechIndex;
  return `live-answer-${turnId}${index == null ? '' : `-${index}`}`;
}

export function upsertLiveNarration(
  work: LiveWorkRow[], turnId: string, transcript: string, phase: 'open' | 'closed', startedAt: number,
) {
  const text = transcript.trim();
  const index = work.findLastIndex(row => row.type === 'work_note' && row.isStreaming);
  const prior = work[index];
  if (!text && !prior) return work;
  const now = Date.now();
  const answerId = prior?.answerId || liveAnswerId(turnId, work);
  const noteId = `narration-${answerId}`;
  const open = phase === 'open';
  const note = {
    type: 'work_note', id: noteId, noteId, answerId, turnId, runId: turnId,
    speechIndex: prior?.speechIndex ?? ((work.findLast(row => row.speechIndex != null)?.speechIndex ?? 0) + 1),
    text: text || prior?.text,
    isLive: true, isStreaming: open, isLiveTyping: open,
    streamState: open ? 'open' : 'closed',
    startTime: prior?.startTime ?? startedAt, timestamp: prior?.timestamp ?? startedAt,
    ...(!open ? { endTime: now, status: 'completed' } : {}),
  };
  if (!prior) return [...work, note];
  const next = work.slice();
  next[index] = note;
  return next;
}
