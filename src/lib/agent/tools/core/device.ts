import { z } from 'zod';
import { deviceCommand, deviceToolSchema } from '../../../devices/commands';
import { devices } from '../../../devices/service';
import { currentToolChat } from '../../tool-approval-runtime';
import { deviceVision } from '../../computer/tool-vision';
import type { ToolDefinition } from '../../schemas';
import { enforceToolCapability } from '../security/tool_policy';

const description = 'Use the shared Device panel for Android phones over USB or Wi-Fi, emulators and iOS Simulators. Start with list. setup installs Expo Device Hub via npm. wireless opens private pairing controls. connect uses an already paired address. open takes deviceId, then use sessionId from the result. inspect returns accessibility bounds, screenshot returns an image. Tap or swipe with 0–1 coordinates from the top left. Observe after each action. Never request a pairing code in chat.';

export const deviceTool: ToolDefinition = {
  name: 'device', category: 'automation', description, modelDescription: description,
  inputSchema: deviceToolSchema, outputSchema: z.object({ success: z.boolean() }).passthrough(),
  async execute(raw, context) {
    const decision = enforceToolCapability('device', raw, context);
    if (!decision.allowed) return { success: false, error: decision.reason };
    const chat = currentToolChat();
    if (!chat) return { success: false, error: 'Use Device from an active EterX chat.' };
    const input = deviceToolSchema.safeParse(raw);
    if (!input.success) return { success: false, error: 'Invalid Device arguments. Pairing codes belong only in the Device tab.' };
    const command = deviceCommand.safeParse(input.data);
    if (!command.success) {
      const issue = command.error.issues[0];
      return { success: false, error: issue.path.join('.') + ' — ' + issue.message };
    }
    try {
      const result = await devices.execute(chat, command.data, true, context?.abortSignal);
      if (result instanceof Uint8Array) {
        const view = new DataView(result.buffer, result.byteOffset, result.byteLength);
        return {
          success: true, width: view.getUint32(16), height: view.getUint32(20),
          [deviceVision]: { inlineData: { data: Buffer.from(result).toString('base64'), mimeType: 'image/png' } },
        };
      }
      return { success: true, ...result };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Device command failed. Observe before retrying.' };
    }
  },
};
