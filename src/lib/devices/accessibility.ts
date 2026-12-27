import { z } from 'zod';
import type { DeviceElement, MobileDevice } from './contracts';
import { hubRequest, type Hub } from './hub';
import { vendor } from './video';

const androidNode = z.object({
  bounds: z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() }),
  text: z.string().nullish(), contentDescription: z.string().nullish(), className: z.string().nullish(),
  password: z.boolean().optional(), clickable: z.boolean().optional(),
});
const iosNode = z.object({
  frame: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  AXLabel: z.string().nullish(), type: z.string().nullish(), children: z.array(z.unknown()).optional(),
});

// Convert the platform trees into the same coordinate space used for touch input.
export function elements(data: unknown, ios: boolean) {
  const result: DeviceElement[] = [];
  let w = 0, h = 0;
  const add = (label: string, role: string, x: number, y: number, width: number, height: number) => {
    if (!(w && h && width > 0 && height > 0) || (width >= w * .96 && height >= h * .94)) return;
    if (x + width <= 0 || y + height <= 0 || x >= w || y >= h) return;
    result.push({ label: label.slice(0, 180), role, x: x / w, y: y / h, width: width / w, height: height / h });
  };
  if (ios && Array.isArray(data)) {
    const queue = data.slice();
    for (let i = 0; i < queue.length && i < 3000 && result.length < 400; i++) {
      const node = iosNode.safeParse(queue[i]).data;
      if (!node) continue;
      const { x, y, width, height } = node.frame;
      if (!w) { w = width; h = height; }
      add(node.AXLabel || '', node.type || '', x, y, width, height);
      if (node.children) queue.push(...node.children.slice(0, 1000));
    }
  } else if (!ios) {
    const nodes = z.object({ nodes: z.array(z.unknown()) }).safeParse(data).data?.nodes ?? [];
    for (const raw of nodes.slice(0, 3000)) {
      const node = androidNode.safeParse(raw).data;
      if (!node) continue;
      const { left, top, right, bottom } = node.bounds;
      if (!w) { w = right; h = bottom; }
      const label = node.password ? 'Password field' : node.text || node.contentDescription || '';
      if (label || node.clickable) add(label, node.className?.split('.').pop() || '', left, top, right - left, bottom - top);
      if (result.length >= 400) break;
    }
  }
  if (!w || !h) throw new Error('No accessibility tree available. Try a screenshot.');
  return result;
}

export async function inspect(hub: Hub, device: MobileDevice, signal: AbortSignal) {
  const ios = device.platform === 'ios';
  const id = encodeURIComponent(device.id);
  const path = ios ? '/helper/' + id + '/ax' : '/api/accessibility?device=' + id;
  return elements(await (await hubRequest(hub, vendor(device) + path, { signal })).json(), ios);
}
