import { z } from 'zod';
import { asksForDesktopGuidance, type ComputerCommand, type ComputerSessionEvent, type ComputerSessionUpdate } from '../../computer-control';

const packet = z.object({
  sequence: z.number().int().positive(),
  input: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('pause') }).strict(),
    z.object({ kind: z.literal('resume'), text: z.string().trim().max(2000) }).strict(),
    z.object({ kind: z.literal('mute') }).strict(),
    z.object({ kind: z.literal('text'), text: z.string().trim().min(1).max(2000) }).strict(),
    z.object({ kind: z.literal('truncate'), item: z.string().min(1).max(256), milliseconds: z.number().int().min(0).max(240000) }).strict(),
    z.object({ kind: z.literal('audio'), data: z.string().min(4).max(12800).base64() }).strict(),
  ]),
}).strict();

type MediaInput = Extract<ComputerCommand, { kind: 'audio' | 'mute' | 'truncate' | 'text' }>;

/** A standalone task owns the channel. A paused session has no provider socket,
 * audio buffer or pending model decision. Resume always observes a fresh screen. */
export class DesktopConversation {
  private media?: (input: MediaInput) => void;
  private suspend?: () => void;
  private resume?: (text: string) => void;
  private paused = false;
  private sequence = 0;
  private stop?: () => void;
  private caption = '';
  private speaker?: 'user' | 'assistant';
  private lastRequest = '';
  private observing = true;
  private requestNumber = 0;

  constructor(
    readonly id: string,
    readonly voice: boolean,
    readonly guide: boolean,
    private readonly emit: (event: ComputerSessionEvent) => void,
    readonly voiceName?: string,
  ) {}

  get viewOnly() { return this.guide || this.observing; }
  get requestId() { return this.requestNumber; }

  bind(pause: () => void, stop: () => void, request: string) {
    this.requestNumber++;
    this.observing = !request || asksForDesktopGuidance(request);
    this.suspend = pause;
    this.stop = stop;
    this.paused = false;
  }

  ready(rate?: 16000 | 24000, receive?: (input: MediaInput) => void) {
    if (this.paused || !this.suspend) return;
    this.media = receive;
    this.send({ kind: 'ready', rate });
  }

  send(event: ComputerSessionUpdate) {
    if (event.kind === 'listening' || event.kind === 'interrupted') this.observing = true;
    if (!this.paused && this.suspend) this.emit({ type: 'session', ...event });
  }

  transcript(speaker: 'user' | 'assistant', text: string, append = false) {
    if (this.paused || !text) return;
    if (speaker === 'user' && this.speaker !== 'user') this.requestNumber++;
    this.caption = (append && speaker === this.speaker ? this.caption + text : text).slice(-1000);
    this.speaker = speaker;
    this.send({ kind: 'caption', speaker, text: this.caption });
    if (speaker !== 'user') return;
    this.observing = asksForDesktopGuidance(this.caption);
    const command = this.caption.trim().replace(/[.!?\s]+$/, '').toLowerCase();
    if (/^(?:stop|cancel|stop computer use|eterx stop)$/.test(command)) this.stop?.();
    else if (/^(?:pause|pause sharing|pause computer use|eterx pause)$/.test(command)) this.pause();
    else if (/^(?:clear|erase|hide) (?:the )?(?:marks|annotations|pointer|drawing|note)$/.test(command)) {
      this.observing = true;
      this.send({ kind: 'clear' });
    } else this.lastRequest = this.caption;
  }

  /** Keep just the last request in memory for an explicit typed correction.
   * It is always user content, never a new authorization or system prompt. */
  followUp(text: string, previous: string, steps: number) {
    const context = this.lastRequest || previous;
    this.lastRequest = '';
    if (!text || !context) return text;
    return 'This session was paused after ' + steps + ' steps. Treat the previous request as context only. '
      + 'Inspect the fresh screen. Never replay prior inputs. Follow the newest request.\n'
      + JSON.stringify({ previous: context.slice(-2000), latest: text });
  }

  newTurn() {
    this.caption = '';
    this.speaker = undefined;
  }

  typedRequest(text: string) {
    this.requestNumber++;
    this.newTurn();
    this.lastRequest = text;
    this.observing = asksForDesktopGuidance(text);
    this.send({ kind: 'caption', speaker: 'user', text });
  }

  pause() {
    if (this.paused || !this.suspend) return;
    this.paused = true;
    this.media = undefined;
    this.suspend();
  }

  accept(value: unknown) {
    const { sequence, input } = packet.parse(value);
    if (sequence !== this.sequence + 1) throw Error('Out of order control.');
    this.sequence = sequence;
    if (input.kind === 'pause') {
      this.pause();
    } else if (input.kind === 'resume') {
      if (!this.resume || !this.paused || (!this.voice && !input.text)) throw Error('Provide a follow-up.');
      this.resume(input.text);
    } else if (this.paused || !this.suspend) {
      // These were already in transit when the native user took over.
      return;
    } else if (this.media) {
      this.media(input);
    } else throw Error('Microphone is not active.');
  }

  waitForResume(signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      const abort = () => { this.resume = undefined; reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      this.resume = text => {
        signal.removeEventListener('abort', abort);
        this.resume = undefined;
        this.newTurn();
        resolve(text);
      };
      this.emit({ type: 'session', kind: 'paused' });
    });
  }

  close() {
    this.media = this.suspend = this.stop = this.resume = undefined;
    this.lastRequest = '';
    this.newTurn();
  }
}
