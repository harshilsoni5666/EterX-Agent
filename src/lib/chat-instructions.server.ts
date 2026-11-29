import { buildChatInstructionPrompt, mergeChatInstructions, type ChatInstructionMetadata } from './chat-instructions';
import { loadChatById } from './chat-store';

export async function resolveChatInstructionPrompt(
  chatId: string | undefined,
  selection: ChatInstructionMetadata['chatInstructions'],
): Promise<string> {
  if (!selection?.length) return '';
  if (!chatId) return buildChatInstructionPrompt(selection);
  // The first request can reach the provider before its chat snapshot is
  // created. Later requests, including queued ones, respect saved removals.
  const stored = await loadChatById(chatId).catch(() => ({ chatInstructions: [] })) as ChatInstructionMetadata | null;
  return buildChatInstructionPrompt(
    mergeChatInstructions(stored ?? {}, { chatInstructions: selection }).chatInstructions,
  );
}
