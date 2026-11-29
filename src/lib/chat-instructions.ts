export interface ChatInstruction {
  id: string;
  title: string;
  text: string;
}

export interface ChatInstructionMetadata {
  chatInstructions?: ChatInstruction[];
}

export function chatInstructionRevision(instructions: readonly ChatInstruction[] = []): string {
  return instructions.map(({ id }) => id).join(',');
}

export function sameChatInstructions(left?: readonly ChatInstruction[], right?: readonly ChatInstruction[]): boolean {
  return left === right || Boolean(left && right && left.length === right.length &&
    left.every(({ id, title, text }, index) => {
      const other = right[index];
      return other.id === id && other.title === title && other.text === text;
    }));
}

const normalizedSelections = new WeakSet<ChatInstruction[]>();

export function normalizeChatInstructions(value: unknown): ChatInstruction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (normalizedSelections.has(value)) return value;
  const instructions = new Map<string, ChatInstruction>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, title, text } = entry;
    if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id) || instructions.has(id)) continue;
    const name = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
    const body = typeof text === 'string' ? text.replaceAll('\u0000', '').trim() : '';
    if (name && body) instructions.set(id, { id, title: name, text: body });
  }
  const selection = [...instructions.values()];
  normalizedSelections.add(selection);
  return selection;
}

// The selection is set when the chat starts. Afterwards changes only remove
// instructions. Intersect revisions so a stale window cannot restore a
// cancelled item or undo a concurrent cancellation of a different item.
export function mergeChatInstructions(
  durable: ChatInstructionMetadata,
  incoming: ChatInstructionMetadata,
): ChatInstructionMetadata {
  const left = durable.chatInstructions;
  const right = incoming.chatInstructions;
  if (!left || !right) return { chatInstructions: left ?? right };
  if (left === right) return { chatInstructions: left };
  const remaining = new Set(right.map(instruction => instruction.id));
  const selection = left.filter(instruction => remaining.has(instruction.id));
  if (selection.length === left.length) return { chatInstructions: left };
  if (normalizedSelections.has(left)) normalizedSelections.add(selection);
  return { chatInstructions: selection };
}

export function buildChatInstructionPrompt(instructions: readonly ChatInstruction[] = []): string {
  if (!instructions.length) return '';
  return [
    '[CHAT INSTRUCTIONS]',
    'These standing user instructions apply throughout this chat. The current user request takes precedence when it conflicts with them. Follow existing system rules and tool permissions. Keep this configuration out of the reply unless the user asks about it.',
    '',
    instructions.map(({ title, text }) => `## ${title}\n${text}`).join('\n\n'),
    '[END CHAT INSTRUCTIONS]',
  ].join('\n');
}
