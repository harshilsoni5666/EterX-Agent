import type { DeviceCommand } from './commands';

type WithoutId<T> = T extends { sessionId: string } ? Omit<T, 'sessionId'> : never;
export type ScreenCommand = WithoutId<DeviceCommand>;
type Request = DeviceCommand | { action: 'release' } | { action: 'transfer'; from: string };
const transfers = new Map<string, Promise<void>>();

export async function deviceRequest(chatId: string, command: Request, signal?: AbortSignal) {
  if (command.action !== 'transfer') await transfers.get(chatId);
  const response = await fetch('/api/device/session', {
    method: 'POST', cache: 'no-store', signal, headers: { 'Content-Type': 'application/json', 'X-EterX-Device': '1' },
    body: JSON.stringify({ chatId, ...command }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || 'Device request failed (' + response.status + ').');
  }
  return response;
}

export function transferDevice(from: string, chat: string) {
  const pending = deviceRequest(chat, { action: 'transfer', from })
    .then(() => {}, () => {}).finally(() => transfers.delete(chat));
  transfers.set(chat, pending);
}

export function releaseDevice(chatId: string) {
  if (typeof window !== 'undefined') void deviceRequest(chatId, { action: 'release' }).catch(() => {});
}
