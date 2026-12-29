import { z } from 'zod';
import { buttons, orientations } from './contracts';

const coordinate = z.number().min(0).max(1);
const id = z.string().trim().min(1).max(256);
const app = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_-]+)+$/).max(220);
const url = z.string().max(2048).regex(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"\x00-\x1f\\]+$/)
  .refine(value => !/^(file|javascript|data|intent|content):/i.test(value), 'Unsupported link type.');
const point = { x: coordinate, y: coordinate };
const address = z.string().trim().refine(value => {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):([1-9]\d{0,4})$/.exec(value);
  if (!match || +match[2] > 65535) return false;
  const parts = match[1].split('.');
  if (parts.some(v => +v > 255 || String(+v) !== v)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}, 'Use the private IPv4 address and port shown in Wireless debugging.');

// The portable model schema stays flat. Enforce each action's required fields again at the boundary.
const actions = ['list', 'setup', 'wireless', 'connect', 'open', 'inspect', 'screenshot', 'tap', 'swipe', 'type', 'button',
  'rotate', 'appearance', 'launch', 'open_url', 'close'] as const;
export const deviceToolSchema = z.object({
  action: z.enum(actions),
  deviceId: id.optional().describe('Required for open. Copy from list.'),
  sessionId: id.optional().describe('Required after open. Ties input to the observed screen.'),
  address: address.optional().describe('connect only. Already paired phone’s LAN IPv4:port, never a pairing code.'),
  x: coordinate.optional(), y: coordinate.optional(), endX: coordinate.optional(), endY: coordinate.optional(),
  duration: z.number().int().min(50).max(3000).optional(),
  text: z.string().min(1).max(3000).optional(), button: z.enum(buttons).optional(),
  orientation: z.enum(orientations).optional(), appearance: z.enum(['dark', 'light']).optional(),
  appId: app.optional(), url: url.optional(),
}).strict();

const target = { sessionId: id };
export const deviceCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), sessionId: id.optional() }),
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('setup') }),
  z.object({ action: z.literal('wireless') }),
  z.object({ action: z.literal('pair'), address, code: z.string().regex(/^\d{6}$/) }),
  z.object({ action: z.literal('connect'), address }),
  z.object({ action: z.literal('disconnect'), deviceId: id }),
  z.object({ action: z.literal('open'), deviceId: id }),
  z.object({ action: z.literal('share'), ...target, enabled: z.boolean() }),
  z.object({ action: z.literal('stream'), ...target }),
  z.object({ action: z.literal('inspect'), ...target }),
  z.object({ action: z.literal('screenshot'), ...target }),
  z.object({ action: z.literal('tap'), ...target, ...point }),
  z.object({ action: z.literal('swipe'), ...target, ...point, endX: coordinate, endY: coordinate, duration: z.number().int().min(50).max(3000).default(330) }),
  z.object({ action: z.literal('type'), ...target, text: z.string().min(1).max(3000) }),
  z.object({ action: z.literal('button'), ...target, button: z.enum(buttons) }),
  z.object({ action: z.literal('rotate'), ...target, orientation: z.enum(orientations) }),
  z.object({ action: z.literal('appearance'), ...target, appearance: z.enum(['dark', 'light']) }),
  z.object({ action: z.literal('launch'), ...target, appId: app }),
  z.object({ action: z.literal('open_url'), ...target, url }),
  z.object({ action: z.literal('terminate'), ...target, appId: app }),
  z.object({ action: z.literal('font'), ...target, scale: z.enum(['small', 'normal', 'large', 'largest']) }),
  z.object({ action: z.literal('location'), ...target, latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }),
  z.object({ action: z.literal('shutdown'), ...target }),
  z.object({ action: z.literal('close'), ...target }),
]);
export type DeviceCommand = z.infer<typeof deviceCommand>;
