type PlaybackText = { owner: string; text: string };

type PlaybackHistoryRecord = {
  sourceSeen: boolean;
  source?: PlaybackText;
  rendered?: PlaybackText;
};

export type PlaybackHistory = { records: Map<string, PlaybackHistoryRecord> };

export type PlaybackEntry = {
  id: string;
  owner: string;
  text: string;
};

export const normalizePlaybackText = (text: string) => text.replace(/\r\n?/g, '\n').trim();

/** Keep one history record per playback ID, including IDs with empty text. */
export function createPlaybackHistory(entries: readonly PlaybackEntry[]): PlaybackHistory {
  const history: PlaybackHistory = { records: new Map() };
  for (const entry of entries) rememberPlaybackSource(history, entry);
  return history;
}

export function rememberPlaybackSource(history: PlaybackHistory, entry: PlaybackEntry): void {
  const previous = history.records.get(entry.id) || { sourceSeen: false };
  const text = normalizePlaybackText(entry.text);
  if (!text) {
    if (previous.sourceSeen) return;
    history.records.set(entry.id, { ...previous, sourceSeen: true });
    return;
  }

  const source = previous.rendered?.owner === entry.owner && previous.rendered.text === text
    ? previous.rendered
    : previous.source?.owner === entry.owner && previous.source.text === text
      ? previous.source
      : { owner: entry.owner, text };
  if (previous.sourceSeen && previous.source === source) return;
  history.records.set(entry.id, { ...previous, sourceSeen: true, source });
}

export function rememberPlaybackRender(
  history: PlaybackHistory,
  id: string,
  owner: string,
  text: string,
): void {
  const renderedText = normalizePlaybackText(text);
  if (!renderedText) return;
  const previous = history.records.get(id) || { sourceSeen: false };
  const rendered = previous.source?.owner === owner && previous.source.text === renderedText
    ? previous.source
    : previous.rendered?.owner === owner && previous.rendered.text === renderedText
      ? previous.rendered
      : { owner, text: renderedText };
  if (previous.rendered === rendered) return;
  history.records.set(id, { ...previous, rendered });
}

export function hasSeenPlaybackId(history: PlaybackHistory, id: string): boolean {
  return history.records.get(id)?.sourceSeen === true;
}

/**
 * Match the same prior source/rendered variants used by playback replay
 * suppression, while sharing a record when both variants agree.
 */
export function matchesPreviouslyReadPlaybackText(
  history: PlaybackHistory,
  owner: string,
  text: string,
  currentOwners: ReadonlyMap<string, string>,
): boolean {
  const matches = (id: string, candidate: string) => Boolean(candidate && (
    candidate === text || (!currentOwners.has(id) && Math.min(candidate.length, text.length) >= 24
      && (candidate.startsWith(text) || text.startsWith(candidate)))
  ));
  for (const [id, record] of history.records) {
    const rendered = record.rendered;
    const source = record.source;
    if (rendered?.owner === owner && matches(id, rendered.text)) return true;
    if (source?.owner === owner && source !== rendered && matches(id, source.text)) return true;
  }
  return false;
}
