import { Buffer } from 'node:buffer';

const MAX_PERSISTED_CONSOLE_CHUNK_CHARS = 6_000;

// V8 can keep the entire source string alive through a short slice. Copy
// only when the retained prefix/suffix would pin a much larger payload.
// UTF-16 preserves code units even when a chunk ends inside a surrogate pair.
export function retainedSlice(source: string, start: number, end?: number): string {
  const slice = source.slice(start, end);
  return source.length - slice.length >= 64 * 1024
    ? Buffer.from(slice, 'utf16le').toString('utf16le')
    : slice;
}

export function compactTraceEvent(traceEvent: any): any {
  if (!traceEvent || typeof traceEvent !== 'object') return traceEvent;

  if (traceEvent.type === 'file_preview') {
    const { content, diffLines, ...rest } = traceEvent;
    const compact: any = { ...rest };
    if (typeof content === 'string') {
      compact.contentPreview = retainedSlice(content, 0, 2000);
      compact._contentStripped = content.length > compact.contentPreview.length;
    }
    if (Array.isArray(diffLines)) {
      compact.diffLines = diffLines.slice(-80);
      compact._diffLinesStripped = Boolean(traceEvent._diffLinesStripped || diffLines.length > compact.diffLines.length);
    }
    return compact;
  }

  if (traceEvent.type === 'console_output') {
    const { output, content, outputPreview, ...rest } = traceEvent;
    const outputText = String(output ?? content ?? outputPreview ?? '');
    const isDelta = traceEvent.isDelta === true;
    const compactOutput = outputText.length <= MAX_PERSISTED_CONSOLE_CHUNK_CHARS
      ? outputText
      : isDelta
        ? retainedSlice(outputText, -MAX_PERSISTED_CONSOLE_CHUNK_CHARS)
        : `${retainedSlice(outputText, 0, 1_500)}\n...[terminal output compacted]...\n${retainedSlice(outputText, -(MAX_PERSISTED_CONSOLE_CHUNK_CHARS - 1_500))}`;
    const outputEnd = Number(traceEvent.outputEnd);
    return {
      ...rest,
      output: compactOutput,
      ...(isDelta && outputText.length > MAX_PERSISTED_CONSOLE_CHUNK_CHARS && Number.isFinite(outputEnd)
        ? { outputStart: Math.max(0, outputEnd - compactOutput.length) }
        : {}),
      _contentStripped: traceEvent._contentStripped === true || outputText.length > compactOutput.length,
    };
  }

  // Keep cumulative thought snapshots intact. Compacting a thought update
  // inserts non-model text into the stream and causes later updates to lose
  // everything after the compaction boundary.
  if (traceEvent.type === 'work_note' && typeof traceEvent.text === 'string' && traceEvent.text.length > 12000) {
    return {
      ...traceEvent,
      text: `${retainedSlice(traceEvent.text, 0, 12000)}\n...[trace compacted]`,
      _contentStripped: true,
    };
  }

  return traceEvent;
}
