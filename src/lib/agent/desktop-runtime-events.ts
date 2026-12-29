// A transport hint for heartbeats and renderer refreshes only. Never use
// this header to authorize requests or decide which runs survive closing.
export function isDesktopRemoteRequest(req: Request): boolean {
  const client = req.headers.get('x-eterx-client');
  return client === 'mobile' || client === 'machine';
}

// Hints only. The renderer still reads the authoritative snapshot, including
// after a window reload, system sleep, or an interrupted desktop connection.
// No message text, paths, account information or task IDs cross this channel.
export function notifyDesktopWork(kind: 'schedules' | 'agents' | 'chats', revision?: number) {
  if (!process.env.ETERX_DESKTOP_PARENT_PID) return;
  const message = 'eterx:changed:' + kind + (kind === 'chats' ? ':' + revision : '');
  try {
    const port = (process as NodeJS.Process & { parentPort?: { postMessage(value: string): void } }).parentPort;
    if (port) port.postMessage(message);
    else if (process.connected && process.send) process.send(message, () => {});
  } catch { /* The desktop may already be closing. */ }
}
