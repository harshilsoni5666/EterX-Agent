import type { ComputerTaskEvent, ComputerSessionEvent, ComputerCommand } from './computer-control';

export type ActiveComputerTask = {
  id: string;
  controller: AbortController;
  voice?: boolean;
  voiceName?: string;
  guide?: boolean;
  onSession?: (event: ComputerSessionEvent) => void;
};

const ENDPOINT = '/api/computer/task';
const HEADERS = { 'Content-Type': 'application/json' };
let closing: Promise<void> | undefined;

/** Ordered, task-scoped IPC to the native desktop lease. Never replay input. */
export function computerCommandWriter(task: ActiveComputerTask, failed: (error: Error) => void) {
  const api = (window as Window & { electronAPI?: {
    sendComputerBarControl?: (id: string, sequence: number, input: ComputerCommand) => void;
  } }).electronAPI;
  if (!api?.sendComputerBarControl) throw Error('Restart the updated EterX desktop app to use the floating bar.');
  const send = api.sendComputerBarControl;
  let sequence = 0;
  return (input: ComputerCommand) => {
    if (task.controller.signal.aborted) return;
    try { send(task.id, ++sequence, input); }
    catch { failed(Error('Lost the Computer Use controls. No input was retried.')); }
  };
}

export function stopComputerTask(task: ActiveComputerTask | null) {
  if (!task) return;
  task.controller.abort();
  const request: Promise<void> = fetch(ENDPOINT, {
    method: 'DELETE',
    headers: HEADERS,
    body: JSON.stringify({ id: task.id }),
    keepalive: true,
    signal: AbortSignal.timeout(2500),
  }).then(() => {}, () => {}).finally(() => {
    if (closing === request) closing = undefined;
  });
  closing = request;
}

export async function streamComputerTask(
  task: ActiveComputerTask,
  goal: string,
  selection: string,
  onEvent: (event: ComputerTaskEvent) => void,
) {
  if (closing) await closing;
  task.controller.signal.throwIfAborted();
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ id: task.id, goal, selection, voice: task.voice, voiceName: task.voiceName,
      guide: task.guide, interactive: Boolean(task.onSession) }),
    signal: task.controller.signal,
  });
  if (!response.ok || !response.body) {
    const error = await response.json().catch(() => ({}));
    throw Error(error.error || 'Could not start Computer Use.');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let receivedResult = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as ComputerTaskEvent | ComputerSessionEvent;
        if (event.type === 'session') {
          task.onSession?.(event);
          continue;
        }
        if (event.type === 'result') receivedResult = true;
        onEvent(event);
      }
    }
    if (!receivedResult) {
      throw Error('The desktop connection closed. Inspect the screen before starting another task.');
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
