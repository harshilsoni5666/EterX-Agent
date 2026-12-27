const GENERIC_ACCOUNT_LABEL =
  /^(?:(?:Google|Cursor|Grok|Claude|ChatGPT)\s+account(?:\s+\d+)?|Connection\s+\d+|Existing\s+CLI\s+login|Unfinished\s+connection)$/i;

export function normalizeAccountEmail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  if (!clean || clean.length > 254 || !clean.includes('@') || /\s/.test(clean)) return undefined;
  return clean;
}

export function normalizePlanLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim();
  if (!clean || clean.length > 80) return undefined;
  return clean;
}

export function humanizeTierName(raw: string): string | undefined {
  const clean = raw.trim();
  if (!clean || clean.length > 48) return undefined;
  return clean
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, char => char.toUpperCase());
}

export function formatSubscriptionAccountLabel({
  email,
  planLabel,
  fallback,
}: {
  email?: string | null;
  planLabel?: string | null;
  fallback: string;
}): string {
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  const cleanPlan = typeof planLabel === 'string' ? planLabel.trim() : '';
  const base = cleanEmail || fallback.trim();
  return cleanPlan ? `${base} (${cleanPlan})` : base;
}

export function isGenericSubscriptionLabel(
  label: string | null | undefined,
  email?: string | null,
): boolean {
  const clean = typeof label === 'string' ? label.trim() : '';
  if (!clean) return true;
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (cleanEmail && clean.toLowerCase() === cleanEmail) return true;
  return GENERIC_ACCOUNT_LABEL.test(clean);
}
