type Selection = { start: number; end: number };

export function readDictationSelection(input: HTMLTextAreaElement | null, value: string): Selection {
  return input?.value === value
    ? { start: input.selectionStart, end: input.selectionEnd }
    : { start: value.length, end: value.length };
}

function separator(left: string, right: string) {
  if (!left || !right || /[\s([{\u2018\u201c]$/u.test(left) || /^[\s.,;:!?…。，、！？：；)\]}\u2019\u201d]/u.test(right)) return '';
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(left)
    && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(right)) return '';
  return ' ';
}

// Every hypothesis replaces just the dictated range of the original draft.
// Leave the rest of the user's text (including line breaks) byte-for-byte intact.
export function dictationDraft(base: string, selection: Selection, text: string) {
  const before = base.slice(0, selection.start);
  const after = base.slice(selection.end);
  const prefix = before + separator(before, text);
  const caret = prefix.length + text.length;
  return { value: prefix + text + separator(text, after) + after, start: prefix.length, caret };
}

export type DictationPaint = {
  input: HTMLTextAreaElement;
  value: string;
  selection: Selection;
  scrollTop: number;
  follow: boolean;
  revealStart: number;
  revealEnd: number;
};

export function prepareDictationPaint(
  input: HTMLTextAreaElement,
  previous: string,
  previousSelection: Selection,
  next: ReturnType<typeof dictationDraft>,
): DictationPaint {
  const { selectionStart, selectionEnd } = input;
  // Several decoder events may arrive before React paints the first one.
  const following = input.value !== previous || (selectionStart === previousSelection.start && selectionEnd === previousSelection.end);
  const delta = next.value.length - previous.length;
  const mapPosition = (position: number) => {
    if (position >= previousSelection.end) return position + delta;
    return Math.min(position, next.caret);
  };
  const selection = following
    ? { start: next.caret, end: next.caret }
    : { start: mapPosition(selectionStart), end: mapPosition(selectionEnd) };
  // A revised hypothesis can correct earlier words. Never replay that whole
  // passage. Animate only the new tail, beginning on a word boundary.
  let revealStart = next.start;
  while (revealStart < next.caret && previous[revealStart] === next.value[revealStart]) revealStart++;
  if (revealStart < previousSelection.end && previousSelection.start === previousSelection.end) {
    revealStart = Math.min(next.caret, previousSelection.end);
    while (revealStart < next.caret && !/\s/u.test(next.value[revealStart])) revealStart++;
  }
  return {
    input, value: next.value, selection, scrollTop: input.scrollTop,
    follow: following && next.caret === next.value.length && input.scrollHeight - input.clientHeight - input.scrollTop < 8,
    revealStart: following ? revealStart : next.caret, revealEnd: next.caret,
  };
}

// Keep the native value, clipboard, selection and Send in sync from the first
// frame. Only the temporary, non-interactive copy has staggered word opacity.
export function paintDictation({ input, value, selection, scrollTop, follow, revealStart, revealEnd }: DictationPaint) {
  input.setSelectionRange(selection.start, selection.end);
  input.scrollTop = follow ? input.scrollHeight : scrollTop;
  const parent = input.offsetParent;
  if (revealStart >= revealEnd || !(parent instanceof HTMLElement) || !input.clientWidth
    || value.length > 8000 || document.hidden || typeof input.animate !== 'function'
    || window.matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches) return;

  const style = getComputedStyle(input);
  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  Object.assign(layer.style, {
    position: 'absolute', pointerEvents: 'none', userSelect: 'none', overflow: 'hidden',
    boxSizing: 'border-box', margin: '0', zIndex: '1',
    left: `${input.offsetLeft + input.clientLeft}px`, top: `${input.offsetTop + input.clientTop}px`,
    width: `${input.clientWidth}px`, height: `${input.clientHeight}px`,
    padding: style.padding, fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
    fontStyle: style.fontStyle, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    textAlign: style.textAlign, direction: style.direction, color: style.color, tabSize: style.tabSize,
    whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap, wordBreak: style.wordBreak,
    maskImage: style.maskImage,
  });
  layer.append(value.slice(0, revealStart));
  const words = value.slice(revealStart, revealEnd).match(/\s*\S+\s*/gu);
  if (!words) return;
  const step = Math.ceil(words.length / 6);
  for (let i = 0; i < words.length; i += step) {
    const span = document.createElement('span');
    span.textContent = words.slice(i, i + step).join('');
    layer.append(span);
    span.animate([{ opacity: 0.14 }, { opacity: 1 }], {
      duration: 145, delay: 18 * (i / step), fill: 'backwards', easing: 'ease-out',
    });
  }
  layer.append(value.slice(revealEnd));
  parent.append(layer);
  layer.scrollTop = input.scrollTop;
  const original = input.style.webkitTextFillColor;
  const events = new AbortController();
  const clear = () => {
    if (events.signal.aborted) return;
    events.abort();
    clearTimeout(timer);
    layer.remove();
    input.style.webkitTextFillColor = original;
  };
  const timer = setTimeout(clear, 245);
  for (const type of ['beforeinput', 'pointerdown', 'keydown', 'compositionstart', 'wheel']) {
    input.addEventListener(type, clear, { signal: events.signal });
  }
  input.addEventListener('scroll', () => { layer.scrollTop = input.scrollTop; }, { signal: events.signal });
  window.addEventListener('resize', clear, { signal: events.signal });
  input.style.webkitTextFillColor = 'transparent';
  return clear;
}
