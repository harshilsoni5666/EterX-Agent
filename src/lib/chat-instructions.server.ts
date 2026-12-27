import { buildChatInstructionPrompt, chatInstructionRevision, sameChatInstructions, type ChatInstructionMetadata } from './chat-instructions';
import { loadChatMetadataById, readCommittedChatInstructions } from './chat-store';
import { estimateContextValueTokens } from './context-usage-breakdown';

type Selection = NonNullable<ChatInstructionMetadata['chatInstructions']>;

export type PinnedChatInstructions = Readonly<{ prompt: string; tokens: number; revision: string }>;
const empty: PinnedChatInstructions = { prompt: '', tokens: 0, revision: '' };

// Chat creation and its first provider request can arrive in either order.
// Hold the first seed only until the chat ledger publishes that selection.
const runtime = globalThis as typeof globalThis & {
  __eterxPinnedInstructions?: {
    pendingSeeds: Map<string, Selection>;
    compiledSelections: WeakMap<Selection, PinnedChatInstructions>;
  };
};
const { pendingSeeds, compiledSelections } = runtime.__eterxPinnedInstructions ||= {
  pendingSeeds: new Map(),
  compiledSelections: new WeakMap(),
};

function compile(selection?: Selection): PinnedChatInstructions {
  if (!selection?.length) return empty;
  const cached = compiledSelections.get(selection);
  if (cached) return cached;
  const prompt = buildChatInstructionPrompt(selection);
  const pin = { prompt, tokens: estimateContextValueTokens(prompt), revision: chatInstructionRevision(selection) };
  compiledSelections.set(selection, pin);
  return pin;
}

export function withPinnedChatInstructions(systemPrompt: string, pin: PinnedChatInstructions): string {
  return pin.prompt ? `${systemPrompt}\n\n${pin.prompt}` : systemPrompt;
}

/** Pass counts to the compactor without making the instruction text available. */
export const pinnedInstructionUsage = ({ tokens, revision }: PinnedChatInstructions) => ({ tokens, revision });

/** Resolve the chat once per run. The reader follows committed cancellations
 *  in memory so later model requests reuse the same retained prefix. */
export async function openPinnedChatInstructions(
  chatId?: string,
  seed?: Selection,
  readStored = false,
): Promise<() => PinnedChatInstructions> {
  if (!chatId) {
    const pin = compile(seed);
    return () => pin;
  }
  if (!readStored) return () => empty;
  let hasStoredChat: boolean;
  try {
    hasStoredChat = Boolean(await loadChatMetadataById(chatId));
  } catch {
    return () => empty;
  }
  if (!hasStoredChat && seed?.length && !pendingSeeds.has(chatId)) {
    pendingSeeds.set(chatId, seed);
    if (pendingSeeds.size > 128) {
      const oldest = pendingSeeds.keys().next().value;
      if (oldest !== undefined) pendingSeeds.delete(oldest);
    }
  }
  const readCurrent = () => {
    const committed = readCommittedChatInstructions(chatId);
    const pending = pendingSeeds.get(chatId);
    if (committed) {
      hasStoredChat = true;
      if (pending && sameChatInstructions(pending, committed) && !compiledSelections.has(committed)) {
        compiledSelections.set(committed, compile(pending));
      }
      pendingSeeds.delete(chatId);
      return compile(committed);
    }
    if (hasStoredChat) {
      pendingSeeds.delete(chatId);
      return empty;
    }
    return compile(pending ?? seed);
  };
  readCurrent();
  return readCurrent;
}
