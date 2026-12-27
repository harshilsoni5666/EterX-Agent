// Route bundles share admission state with the registry, direct chat and
// standalone custom-agent streams. All claims are synchronous.
const globals = globalThis as typeof globalThis & {
  __eterxRewinds?: Set<string>;
  __eterxCustomTurns?: Map<string, number>;
};
const rewinds = globals.__eterxRewinds ??= new Set<string>();
const custom = globals.__eterxCustomTurns ??= new Map<string, number>();

export const isRewinding = (id: string) => rewinds.has(id);
export const hasCustomTurn = (id: string) => custom.has(id);

export function reserveRewind(id: string) {
  if (rewinds.has(id) || custom.has(id)) throw new Error('Wait for the current action to finish.');
  rewinds.add(id);
  return () => rewinds.delete(id);
}

export function beginCustomTurn(id: string) {
  if (rewinds.has(id)) throw new Error('This chat is being rewound.');
  custom.set(id, (custom.get(id) ?? 0) + 1);
  return () => {
    const remaining = (custom.get(id) ?? 1) - 1;
    if (remaining) custom.set(id, remaining);
    else custom.delete(id);
  };
}
