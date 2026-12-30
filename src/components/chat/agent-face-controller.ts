import { useSyncExternalStore } from 'react';
import {
  isAgentFaceState,
  type AgentFaceReaction,
  type AgentFaceState,
} from './agent-face-model';

export type AgentFaceBurstType = 'none' | 'confetti' | 'stars' | 'sparks' | 'rain' | 'hearts' | 'dots';
export type AgentFaceWinkSide = 'left' | 'right' | 'random';
export type AgentFaceEventName = 'click' | 'statechange' | 'speechend' | 'idle' | 'pulse' | 'burst' | 'status';
export type AgentFaceAttention = 'center' | 'input' | 'scan' | 'work' | 'listen' | 'alert';

export type AgentFaceSnapshot = {
  state: AgentFaceState;
  previousState: AgentFaceState;
  status: string;
  progress: number;
  reaction: AgentFaceReaction;
  sequence: number;
  pulseToken: number;
  pulseColor?: string;
  pulseTimes: number;
  burst: AgentFaceBurstType;
  burstToken: number;
  winkSide: Exclude<AgentFaceWinkSide, 'random'> | null;
  winkToken: number;
  attention: AgentFaceAttention;
  attentionIntensity: number;
  attentionX: number;
  attentionY: number;
  attentionToken: number;
  lastInteractionAt: number;
};

type AgentFaceEventHandler = (...args: any[]) => void;
type TimerId = ReturnType<typeof setTimeout>;

export type AgentFacePublicApi = {
  setState: (name: AgentFaceState | string) => void;
  flash: (name: AgentFaceState | string, ms?: number) => void;
  revert: () => void;
  speak: (text?: string, wpm?: number) => Promise<void>;
  pulse: (color?: string, times?: number) => void;
  burst: (type?: AgentFaceBurstType) => void;
  setStatus: (status: string) => void;
  setProgress: (value: number) => void;
  setAttention: (target?: AgentFaceAttention, intensity?: number, ms?: number) => void;
  wink: (side?: AgentFaceWinkSide) => Promise<void>;
  on: (event: AgentFaceEventName, handler: AgentFaceEventHandler) => void;
  off: (event: AgentFaceEventName, handler: AgentFaceEventHandler) => void;
};

declare global {
  interface Window {
    AgentFace?: AgentFacePublicApi;
  }
}

const initialSnapshot: AgentFaceSnapshot = {
  state: 'idle',
  previousState: 'idle',
  status: '',
  progress: 0,
  reaction: 'none',
  sequence: 0,
  pulseToken: 0,
  pulseTimes: 1,
  burst: 'none',
  burstToken: 0,
  winkSide: null,
  winkToken: 0,
  attention: 'center',
  attentionIntensity: 0,
  attentionX: 0,
  attentionY: 0,
  attentionToken: 0,
  lastInteractionAt: Date.now(),
};

let snapshot = initialSnapshot;
let installed = false;
let trackingActivity = false;
let hasPendingInput = false;
let lastInputAt = Date.now();
let flashTimer: TimerId | null = null;
let speakTimer: TimerId | null = null;
let finishSpeech: (() => void) | null = null;
let winkTimer: TimerId | null = null;
let finishWink: (() => void) | null = null;
let burstTimer: TimerId | null = null;
let attentionTimer: TimerId | null = null;
let pauseThinkingTimer: TimerId | null = null;
let pauseDeepThinkingTimer: TimerId | null = null;
let idleWaitingTimer: TimerId | null = null;
let idleSleepyTimer: TimerId | null = null;
let idleSleepingTimer: TimerId | null = null;
let inputReactionTimer: TimerId | null = null;
let pendingInputReaction: { previousValue: string; nextValue: string } | null = null;
let lastActivityScheduleAt = Date.now();

const subscribers = new Set<() => void>();
const eventSubscribers = new Map<AgentFaceEventName, Set<AgentFaceEventHandler>>();

/** A transcript often has no welcome face. Public API listeners still count. */
export const hasAgentFaceAudience = () => subscribers.size > 0 || eventSubscribers.size > 0;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

const emitEvent = (event: AgentFaceEventName, ...args: any[]) => {
  eventSubscribers.get(event)?.forEach(handler => {
    try {
      handler(...args);
    } catch (error) {
      console.warn('[AgentFace] event handler failed', error);
    }
  });
};

const commit = (patch: Partial<AgentFaceSnapshot>) => {
  snapshot = {
    ...snapshot,
    ...patch,
    sequence: snapshot.sequence + 1,
  };
  subscribers.forEach(listener => listener());
};

const normalizeState = (name: AgentFaceState | string): AgentFaceState => {
  if (isAgentFaceState(name)) return name;
  if (name === 'acting') return 'working';
  if (name === 'searching' || name === 'reading') return 'thinking';
  if (name === 'running' || name === 'writing' || name === 'coding') return 'working';
  return 'idle';
};

const clearTimer = (timer: TimerId | null) => {
  if (timer) clearTimeout(timer);
};

const setAttentionInternal = (
  target: AgentFaceAttention = 'center',
  intensity = 0.6,
  ms?: number,
  point: { x?: number; y?: number; automatic?: boolean } = {},
) => {
  clearTimer(attentionTimer);
  commit({
    attention: target,
    attentionIntensity: target === 'center' ? 0 : clamp(intensity, 0, 1),
    attentionX: clamp(point.x ?? 0, -1, 1),
    attentionY: clamp(point.y ?? 0, -1, 1),
    attentionToken: snapshot.attentionToken + 1,
    lastInteractionAt: point.automatic ? snapshot.lastInteractionAt : Date.now(),
  });

  if (ms && target !== 'center') {
    attentionTimer = setTimeout(() => {
      commit({
        attention: 'center',
        attentionIntensity: 0,
        attentionX: 0,
        attentionY: 0,
        attentionToken: snapshot.attentionToken + 1,
      });
    }, Math.max(450, ms));
  }
};

const setStateInternal = (name: AgentFaceState | string, options?: { auto?: boolean; status?: string; reaction?: AgentFaceReaction }) => {
  const nextState = normalizeState(name);
  const oldState = snapshot.state;
  if (nextState === oldState && options?.status === undefined && options?.reaction === undefined) return;

  commit({
    state: nextState,
    previousState: oldState,
    status: options?.status ?? snapshot.status,
    reaction: options?.reaction ?? 'none',
    lastInteractionAt: options?.auto ? snapshot.lastInteractionAt : Date.now(),
  });
  emitEvent('statechange', oldState, nextState);
};

const clearIdle = () => {
  clearTimer(idleWaitingTimer);
  clearTimer(idleSleepyTimer);
  clearTimer(idleSleepingTimer);
  idleWaitingTimer = idleSleepyTimer = idleSleepingTimer = null;
};

const scheduleIdle = () => {
  if (!trackingActivity) return;
  clearIdle();

  idleWaitingTimer = setTimeout(() => {
    if (snapshot.state === 'idle' || snapshot.state === 'calm') {
      setAttentionInternal('scan', 0.34, undefined, { automatic: true });
      setStateInternal('waiting', { auto: true, status: 'Ready when you are' });
      emitEvent('idle', 'waiting');
    }
  }, 20_000);

  idleSleepyTimer = setTimeout(() => {
    if (snapshot.state === 'waiting' || snapshot.state === 'idle' || snapshot.state === 'calm') {
      setAttentionInternal('scan', 0.46, undefined, { automatic: true });
      setStateInternal('waiting', { auto: true, status: 'Still here' });
      commit({ reaction: 'settling' });
    }
  }, 45_000);

  idleSleepingTimer = setTimeout(() => {
    if (snapshot.state === 'waiting' || snapshot.state === 'idle' || snapshot.state === 'calm') {
      setStateInternal('sleeping', { auto: true, status: 'Resting' });
      emitEvent('idle', 'sleeping');
    }
  }, 120_000);
};

const userActivity = () => {
  const dormant = snapshot.state === 'sleeping' || snapshot.state === 'waiting';
  const now = Date.now();
  if (!dormant && now - lastActivityScheduleAt < 2500) return;
  lastActivityScheduleAt = now;
  scheduleIdle();
  if (!dormant) return;
  setAttentionInternal('center');
  setStateInternal('curious', { status: snapshot.status || 'I am here' });
  window.setTimeout(() => {
    if (snapshot.state === 'curious') setStateInternal('idle', { auto: true, status: '' });
  }, 900);
};

function cancelInputReactions() {
  clearTimer(inputReactionTimer);
  clearTimer(pauseThinkingTimer);
  clearTimer(pauseDeepThinkingTimer);
  inputReactionTimer = pauseThinkingTimer = pauseDeepThinkingTimer = null;
  pendingInputReaction = null;
  hasPendingInput = false;
}

function syncActivityTracking() {
  if (typeof window === 'undefined' || trackingActivity === hasAgentFaceAudience()) return;
  trackingActivity = hasAgentFaceAudience();
  if (trackingActivity) {
    window.addEventListener('keydown', userActivity, { passive: true });
    window.addEventListener('pointermove', userActivity, { passive: true });
    window.addEventListener('focus', userActivity);
    scheduleIdle();
  } else {
    window.removeEventListener('keydown', userActivity);
    window.removeEventListener('pointermove', userActivity);
    window.removeEventListener('focus', userActivity);
    clearIdle();
    cancelInputReactions();
  }
}

const api: AgentFacePublicApi = {
  setState(name) {
    clearTimer(flashTimer);
    setStateInternal(name);
    scheduleIdle();
  },

  flash(name, ms = 800) {
    const baseState = snapshot.state;
    clearTimer(flashTimer);
    setStateInternal(name);
    flashTimer = setTimeout(() => {
      setStateInternal(baseState, { auto: true });
      scheduleIdle();
    }, Math.max(80, ms));
  },

  revert() {
    setStateInternal(snapshot.previousState);
    scheduleIdle();
  },

  speak(text = '', wpm = 160) {
    clearTimer(speakTimer);
    // A replacement cancels the old animation, but its caller can still be
    // awaiting completion. Only the current animation may restore the pose.
    finishSpeech?.();
    const baseState = snapshot.state === 'speaking' ? snapshot.previousState : snapshot.state;
    const words = Math.max(1, text.trim().split(/\s+/).filter(Boolean).length);
    const duration = clamp((words / Math.max(80, wpm)) * 60_000, 900, 12_000);
    setStateInternal('speaking', { status: text ? 'Responding' : snapshot.status });
    return new Promise<void>(resolve => {
      finishSpeech = resolve;
      speakTimer = setTimeout(() => {
        speakTimer = null;
        finishSpeech = null;
        setStateInternal(baseState === 'speaking' ? 'calm' : baseState, { auto: true });
        emitEvent('speechend');
        resolve();
      }, duration);
    });
  },

  pulse(color, times = 1) {
    commit({
      pulseToken: snapshot.pulseToken + 1,
      pulseColor: color,
      pulseTimes: clamp(Math.round(times), 1, 4),
      lastInteractionAt: Date.now(),
    });
    emitEvent('pulse', color, times);
    scheduleIdle();
  },

  burst(type = 'stars') {
    clearTimer(burstTimer);
    commit({
      burst: type,
      burstToken: snapshot.burstToken + 1,
      lastInteractionAt: Date.now(),
    });
    // Let the last staggered particle finish, then remove the particle tree.
    // Restoring a hidden window must not replay an old celebration.
    burstTimer = type === 'none' ? null : setTimeout(() => {
      burstTimer = null;
      commit({ burst: 'none' });
    }, 1300);
    emitEvent('burst', type);
    scheduleIdle();
  },

  setStatus(status) {
    const nextStatus = status.trim();
    commit({ status: nextStatus });
    emitEvent('status', nextStatus);
  },

  setProgress(value) {
    commit({ progress: clamp(value, 0, 100) });
  },

  setAttention(target = 'center', intensity = 0.6, ms) {
    setAttentionInternal(target, intensity, ms);
    scheduleIdle();
  },

  wink(side = 'random') {
    const resolvedSide = side === 'random' ? (snapshot.winkToken % 2 === 0 ? 'left' : 'right') : side;
    clearTimer(winkTimer);
    finishWink?.();
    commit({
      winkSide: resolvedSide,
      winkToken: snapshot.winkToken + 1,
      reaction: resolvedSide === 'left' ? 'wink-left' : 'wink-right',
      lastInteractionAt: Date.now(),
    });
    return new Promise<void>(resolve => {
      finishWink = resolve;
      winkTimer = setTimeout(() => {
        winkTimer = null;
        finishWink = null;
        const stillWinking = snapshot.reaction === 'wink-left' || snapshot.reaction === 'wink-right';
        commit({ winkSide: null, ...(stillWinking ? { reaction: 'none' as const } : {}) });
        resolve();
      }, 360);
    });
  },

  on(event, handler) {
    const handlers = eventSubscribers.get(event) ?? new Set<AgentFaceEventHandler>();
    handlers.add(handler);
    eventSubscribers.set(event, handlers);
    syncActivityTracking();
  },

  off(event, handler) {
    const handlers = eventSubscribers.get(event);
    handlers?.delete(handler);
    if (!handlers?.size) eventSubscribers.delete(event);
    syncActivityTracking();
  },
};

export const agentFaceController = {
  ...api,
  getSnapshot: () => snapshot,
  subscribe(listener: () => void) {
    subscribers.add(listener);
    syncActivityTracking();
    return () => {
      subscribers.delete(listener);
      syncActivityTracking();
    };
  },
};

const subscribeStaticSnapshot = () => () => {};
const getStaticSnapshot = () => initialSnapshot;

export function useAgentFaceSnapshot(enabled = true): AgentFaceSnapshot {
  return useSyncExternalStore(
    enabled ? agentFaceController.subscribe : subscribeStaticSnapshot,
    enabled ? agentFaceController.getSnapshot : getStaticSnapshot,
    enabled ? agentFaceController.getSnapshot : getStaticSnapshot,
  );
}

export function ensureAgentFaceController() {
  if (typeof window === 'undefined' || installed) return;
  installed = true;
  window.AgentFace = api;
  syncActivityTracking();
}

function applyAgentFaceInputChange(previousValue: string, nextValue: string) {
  const now = Date.now();
  const delta = nextValue.length - previousValue.length;
  const elapsedSeconds = Math.max(0.08, (now - lastInputAt) / 1000);
  const speed = Math.abs(delta) / elapsedSeconds;

  lastInputAt = now;
  clearTimer(pauseThinkingTimer);
  clearTimer(pauseDeepThinkingTimer);

  if (!hasPendingInput) {
    setAttentionInternal('center');
    agentFaceController.setStatus('');
    agentFaceController.flash('calm', 520);
    return;
  }

  // Gaze saturates at five newlines. A large paste doesn't need a line array.
  const lastBreak = nextValue.lastIndexOf('\n');
  let breaks = 0;
  for (let pos = lastBreak; pos >= 0 && breaks < 5; pos = nextValue.lastIndexOf('\n', pos - 1)) {
    breaks++;
    if (!pos) break;
  }
  const latestColumn = (nextValue.length - lastBreak - 1) % 44;
  const latestX = clamp((latestColumn - 22) / 22, -0.9, 0.9);
  const latestY = clamp(-0.12 + breaks * 0.18, -0.12, 0.78);
  setAttentionInternal('input', clamp(0.56 + speed / 18, 0.56, 0.9), 2600, {
    x: latestX,
    y: latestY,
  });

  if (!previousValue.trim()) {
    agentFaceController.flash('curious', 620);
    agentFaceController.setStatus('Listening to your prompt');
  }

  if (delta < 0) {
    agentFaceController.flash(speed > 5 ? 'thinking' : 'skeptical', 560);
  } else if (speed > 5) {
    agentFaceController.flash('curious', 460);
  } else if (speed > 0 && speed < 1.2 && nextValue.length > 10) {
    agentFaceController.setState('thinking');
    agentFaceController.setStatus('Composing with you');
  }

  if (/\?\s*$/.test(nextValue)) {
    agentFaceController.flash('curious', 700);
    agentFaceController.pulse('rgba(141,214,255,0.4)', 1);
  }

  if (/!\s*$/.test(nextValue)) {
    agentFaceController.flash('excited', 320);
    agentFaceController.burst('stars');
  }

  if (/(\.\.\.)\s*$/.test(nextValue)) {
    agentFaceController.setState('thinking');
    agentFaceController.setStatus('Thinking through it');
  }

  pauseThinkingTimer = setTimeout(() => {
    if (hasPendingInput) {
      agentFaceController.setState('thinking');
      agentFaceController.setStatus('Thinking with you');
    }
  }, 3_000);

  pauseDeepThinkingTimer = setTimeout(() => {
    if (hasPendingInput) {
      agentFaceController.setState('thinking');
      agentFaceController.pulse('rgba(109,211,255,0.28)', 1);
      agentFaceController.setStatus('Holding the thread');
    }
  }, 8_000);
}

export function notifyAgentFaceInputChange(previousValue: string, nextValue: string) {
  if (!hasAgentFaceAudience()) return;
  hasPendingInput = /\S/.test(nextValue);
  if (pendingInputReaction) {
    pendingInputReaction.nextValue = nextValue;
  } else {
    pendingInputReaction = { previousValue, nextValue };
  }
  if (inputReactionTimer) return;

  // Agent-face reactions are decorative. Coalesce rapid keystrokes so its
  // animation subscribers cannot compete with the native caret and textarea
  // paint on the renderer's hot path.
  inputReactionTimer = setTimeout(() => {
    inputReactionTimer = null;
    const pending = pendingInputReaction;
    pendingInputReaction = null;
    if (pending) applyAgentFaceInputChange(pending.previousValue, pending.nextValue);
  }, 96);
}

export function notifyAgentFaceSend() {
  cancelInputReactions();
  if (!hasAgentFaceAudience()) return;
  setAttentionInternal('work', 0.82, 2400);
  agentFaceController.flash('curious', 260);
  window.setTimeout(() => {
    if (!hasAgentFaceAudience()) {
      agentFaceController.setState('idle');
      return;
    }
    agentFaceController.setState('working');
    agentFaceController.setStatus('Processing your message');
    agentFaceController.pulse('rgba(255,255,255,0.24)', 1);
  }, 230);
}

const codeExtensions = new Set(['js', 'jsx', 'ts', 'tsx', 'py', 'go', 'rs', 'java', 'cpp', 'c', 'cs', 'php', 'rb', 'swift', 'kt', 'json', 'css', 'scss', 'html', 'md', 'yml', 'yaml']);
const documentExtensions = new Set(['pdf', 'doc', 'docx', 'txt', 'rtf', 'ppt', 'pptx', 'xls', 'xlsx', 'csv']);

export function notifyAgentFaceFiles(files: Array<File | { name: string; type?: string }>) {
  if (!files.length || !hasAgentFaceAudience()) return;
  setAttentionInternal('scan', 0.78, 2400);

  if (files.length >= 3) {
    agentFaceController.flash('surprised', 300);
    window.setTimeout(() => {
      if (!hasAgentFaceAudience()) return;
      agentFaceController.setState('working');
      agentFaceController.setStatus(`Received ${files.length} files`);
      agentFaceController.burst('dots');
    }, 320);
    return;
  }

  const file = files[0];
  const mime = file.type || '';
  const ext = file.name.split('.').pop()?.toLowerCase() || '';

  if (mime.startsWith('image/')) {
    agentFaceController.flash('surprised', 260);
    window.setTimeout(() => {
      if (!hasAgentFaceAudience()) return;
      agentFaceController.setState('curious');
      agentFaceController.setStatus('Examining image');
      agentFaceController.pulse('rgba(141,214,255,0.38)', 1);
    }, 280);
    return;
  }

  if (codeExtensions.has(ext)) {
    agentFaceController.setState('thinking');
    agentFaceController.setStatus('Reading your code');
    agentFaceController.burst('dots');
    return;
  }

  if (documentExtensions.has(ext)) {
    agentFaceController.setState('thinking');
    agentFaceController.setStatus('Reviewing document');
    return;
  }

  if (mime.startsWith('audio/') || mime.startsWith('video/')) {
    setAttentionInternal('listen', 0.78, 2400);
    agentFaceController.setState('listening');
    agentFaceController.setStatus('Listening to media');
    return;
  }

  agentFaceController.flash('curious', 560);
  window.setTimeout(() => {
    if (!hasAgentFaceAudience()) return;
    agentFaceController.setState('curious');
    agentFaceController.setStatus('Checking attachment');
  }, 460);
}

export function notifyAgentFaceTraceLog(log: any, isThinking: boolean) {
  if (!log) return;
  if (log.type === 'user_action') {
    agentFaceController.pulse('rgba(255,255,255,0.22)', 1);
    return;
  }

  const matches = (pattern: RegExp) => pattern.test(log.type || '') || pattern.test(log.text || '')
    || pattern.test(log.secondary || '') || pattern.test(log.filename || '');
  if (log.type === 'tool_error' || matches(/error|failed|denied|blocked|exception|invalid/i)) {
    setAttentionInternal('alert', 0.78, 2600);
    agentFaceController.setState('error');
    agentFaceController.setStatus('Something needs attention');
    return;
  }

  if (log.type === 'answer') {
    const text = String(log.text || '');
    if (log.isLiveTyping) {
      setAttentionInternal('listen', 0.58, 2200);
      agentFaceController.speak(text.slice(-500));
      return;
    }

    if (/error|failed|cannot|unable|broken|exception/i.test(text)) {
      agentFaceController.setState('sad');
      agentFaceController.setStatus('I hit an issue');
      return;
    }

    agentFaceController.setState('calm');
    agentFaceController.setStatus('');
    window.setTimeout(() => {
      if (!isThinking && agentFaceController.getSnapshot().state === 'calm') {
        agentFaceController.setState('idle');
      }
    }, 1400);
    return;
  }

  if (log.type === 'thought_stream' || log.type === 'work_note' || matches(/search|scan|research|read|inspect|analyz/i)) {
    setAttentionInternal('scan', 0.66, 2400);
    agentFaceController.setState('thinking');
    agentFaceController.setStatus('Structuring next move');
    return;
  }

  if (isThinking) {
    setAttentionInternal('work', 0.62, 2400);
    agentFaceController.setState('working');
    agentFaceController.setStatus('Working through the task');
  }
}
