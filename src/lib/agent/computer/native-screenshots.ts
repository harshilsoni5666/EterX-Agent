import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { nativeScreenActions } from '../../computer-control';
import { type ComputerFrame, type DesktopActivity } from './desktop-activity';
import { parseDesktopStep } from './desktop-step';
import type { CuaActionResult } from './cua-driver';

export { nativeScreenDescription } from '../../computer-control';
export const nativeScreenshotSchema = z.object({
  action: z.enum(nativeScreenActions),
  scope: z.enum(['desktop']).optional(),
  capture_id: z.string().optional().describe('ID of the screenshot used to decide this action.'),
  x: z.number().finite().optional(), y: z.number().finite().optional(),
  x2: z.number().finite().optional(), y2: z.number().finite().optional(),
  text: z.string().max(1500).optional().describe('Text to type or key combination, for example primary+s.'),
  direction: z.enum(['up', 'down']).optional(),
  amount: z.number().int().min(1).max(12).optional(),
  ms: z.number().int().min(0).max(10000).optional(),
  sensitive: z.boolean().optional().describe('Flag a consequential input for the user’s optional review policy.'),
}).strict();

function normalized(value: unknown, size: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= size) {
    throw Error('Use pixel coordinates inside the latest screenshot.');
  }
  return Math.round(Math.min(value / Math.max(1, size - 1), 1) * 1000);
}

type Reference = Pick<ComputerFrame, 'width' | 'height'> & { capture_id: string; capturedAt: number };

/** Each agent action consumes its preceding observation. Background monitor
 * captures must never silently replace the image the coding model saw. */
export class NativeScreenshots {
  private last?: Reference;
  private busy = false;

  async execute(action: string, input: any, activity: DesktopActivity, signal: AbortSignal): Promise<CuaActionResult> {
    const provider = 'EterX desktop';
    const failure = (result: string, uncertain = false): CuaActionResult => ({
      success: false, provider, result, error: result, actionStatus: uncertain ? 'unknown' : 'not_sent',
    });
    if (this.busy) return failure('Wait for the pending desktop action before continuing.');
    if (!activity.frame) return failure('The EterX desktop connection is unavailable.');
    this.busy = true;
    let dispatched = false;
    try {
      signal.throwIfAborted();
      const last = this.last;
      const observe = action === 'see' || action === 'wait_ms';
      const needsImage = !observe && (!last || Date.now() - last.capturedAt > 40_000 ||
        (input.capture_id && input.capture_id !== last.capture_id));
      let step;
      if (action === 'wait_ms') await delay(input.ms ?? 500, undefined, { signal });
      if (!observe && !needsImage && last) {
        const pointer = !['type', 'key'].includes(action);
        if (!pointer && (input.x != null || input.y != null)) return failure('Click first and confirm focus before typing.');
        step = parseDesktopStep({
          action, reason: 'Requested by the current EterX agent.', sensitive: input.sensitive,
          ...(pointer ? { x: normalized(input.x, last.width), y: normalized(input.y, last.height) } : { text: input.text }),
          ...(action === 'drag' ? { x2: normalized(input.x2, last.width), y2: normalized(input.y2, last.height) } : {}),
          ...(action === 'scroll' ? { lines: (input.amount ?? 3) * (input.direction === 'up' ? -1 : 1) } : {}),
        });
      }
      this.last = undefined;
      dispatched = Boolean(step);
      const frame = await activity.frame(step, signal);
      signal.throwIfAborted();
      this.last = { width: frame.width, height: frame.height, capture_id: randomUUID(), capturedAt: Date.now() };
      return {
        success: true, provider, observation: { ...this.last, target: { scope: 'desktop' }, coordinateSpace: 'desktop screenshot pixels' },
        vision: { inlineData: { mimeType: 'image/jpeg', data: frame.data } },
        ...(needsImage ? { observationRequired: true, actionStatus: 'not_sent' as const } : dispatched ? { actionStatus: 'sent' as const } : {}),
        result: needsImage ? 'No input sent. Inspect this new image before choosing an action.'
          : dispatched ? 'Input sent. Inspect the result.' : 'Primary display captured.',
      };
    } catch (error) {
      return failure(error instanceof Error ? error.message.slice(0, 450) : 'Desktop action interrupted.', dispatched);
    } finally { this.busy = false; }
  }
}
