import type { ComputerTaskEvent } from './computer-control';

export type ActiveComputerTask = { id: string; controller: AbortController };

const ENDPOINT = '/api/computer/task';
const HEADERS = { 'Content-Type': 'application/json' };

export function stopComputerTask(task: ActiveComputerTask | null) {
  if (!task) return;
  task.controller.abort();
  void fetch(ENDPOINT, {
    method: 'DELETE',
    headers: HEADERS,
    body: JSON.stringify({ id: task.id }),
    keepalive: true,
  }).catch(() => {});
}

export async function streamComputerTask(
  task: ActiveComputerTask,
  goal: string,
  selection: string,
  onEvent: (event: ComputerTaskEvent) => void,
) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ id: task.id, goal, selection }),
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
        const event = JSON.parse(line) as ComputerTaskEvent;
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
