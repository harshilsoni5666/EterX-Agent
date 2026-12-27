import { randomUUID } from 'node:crypto';
import type { DeviceNotice } from './contracts';

// Shared across the agent and Next route bundles. Only a short-lived navigation hint goes into chat polls.
const globalState = globalThis as typeof globalThis & { __deviceNotices?: Map<string, DeviceNotice> };
const notices = globalState.__deviceNotices ??= new Map();
export function revealDevice(chat: string, view: DeviceNotice['view']) {
  const notice = { id: randomUUID(), view };
  notices.set(chat, notice);
  setTimeout(() => {
    if (notices.get(chat) === notice) notices.delete(chat);
  }, 60_000).unref();
}
export const deviceNotice = (chat: string) => notices.get(chat);
export const clearDeviceNotice = (chat: string) => notices.delete(chat);
