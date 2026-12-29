import { createPlaybackContext } from './audio-output';
import { createDictationCapture, requireMicrophonePermission } from './microphone';
import type { ComputerCommand } from './computer-control';

type MediaApi = { requestLiveMediaPermissions?: () => Promise<{ microphone?: string }> };
type Options = {
  input?: string;
  output?: string;
  send: (command: ComputerCommand) => void;
  failed: (error: Error) => void;
  speaking: (active: boolean) => void;
  listening: (active: boolean) => void;
  microphoneUnavailable: (reason: string) => void;
};

/** A bar owns one playback clock. Microphone tracks exist only between
 * permission + provider readiness and the next mute, pause or stop. */
export class ComputerVoice {
  private readonly context: AudioContext;
  private readonly meter: AnalyserNode;
  private readonly samples = new Float32Array(256);
  private inputLevel = 0;
  private capture?: ReturnType<typeof createDictationCapture>;
  private readonly sources = new Map<AudioBufferSourceNode, { start: number; offset: number; item?: string }>();
  private item?: string;
  private itemDuration = 0;
  private nextStart = 0;
  private closed = false;
  private rate?: 16000 | 24000;

  constructor(private readonly options: Options) {
    this.context = createPlaybackContext(options.output, { latencyHint: 'interactive' });
    this.meter = this.context.createAnalyser();
    this.meter.fftSize = this.samples.length;
    this.meter.connect(this.context.destination);
    void this.context.resume().catch(() => {
      if (!this.closed) options.failed(Error('Could not start voice playback. Check Settings → Voice.'));
    });
  }

  async unmute(rate = this.rate) {
    if (!rate || this.closed || this.capture) return;
    this.rate = rate;
    const { options } = this;
    let started: ReturnType<typeof createDictationCapture> | undefined;
    let receivedAudio = false;
    const unavailable = (reason: string) => {
      if (this.closed || this.capture !== started) return;
      this.mute(receivedAudio);
      options.microphoneUnavailable(reason);
    };
    try {
      const capture = createDictationCapture(
        (pcm, _revision, rms) => {
          if (this.capture !== capture) return;
          receivedAudio = true;
          this.inputLevel = Math.min(1, rms * 10);
          const bytes = new Uint8Array(pcm);
          options.send({ kind: 'audio', data: btoa(String.fromCharCode(...bytes)) });
        },
        () => unavailable('The microphone disconnected.'),
        unavailable,
        rate,
      );
      this.capture = capture;
      started = capture;
      await capture.ready;
      if (this.capture !== capture) return;
      const api = (window as Window & { electronAPI?: MediaApi }).electronAPI;
      const access = await api?.requestLiveMediaPermissions?.();
      if (this.capture !== capture) return;
      requireMicrophonePermission(access?.microphone);
      const active = await capture.start(options.input);
      if (this.capture !== capture) { capture.stop(); return; }
      if (!active) throw Error('Could not open the microphone. Check Settings → Voice.');
      options.listening(true);
    } catch (error) {
      unavailable(error instanceof Error ? error.message : 'Microphone access failed.');
    }
  }

  /** Read by the small animated mark, outside React's render cycle. */
  level() {
    if (this.closed) return 0;
    if (!this.sources.size) return this.inputLevel;
    this.meter.getFloatTimeDomainData(this.samples);
    let power = 0;
    for (const value of this.samples) power += value * value;
    return Math.min(1, Math.sqrt(power / this.samples.length) * 6);
  }

  mute(notify = true) {
    const capture = this.capture;
    this.capture = undefined;
    this.inputLevel = 0;
    capture?.stop();
    if (notify && !this.closed) this.options.send({ kind: 'mute' });
    this.options.listening(false);
  }

  play(data: string, rate: number, item?: string) {
    if (this.closed || !data) return;
    const context = this.context;
    const binary = atob(data);
    if (rate !== 24000 || binary.length % 2 !== 0 || binary.length > rate * 2 * 15) throw Error('Invalid provider audio.');
    const buffer = context.createBuffer(1, binary.length / 2, rate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < channel.length; i++) {
      const value = binary.charCodeAt(i * 2) | binary.charCodeAt(i * 2 + 1) << 8;
      channel[i] = (value << 16 >> 16) / 32768;
    }
    if (this.nextStart - context.currentTime > 25) throw Error('Voice playback fell behind. Computer Use stopped.');
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.meter);
    if (!this.sources.size) this.options.speaking(true);
    const start = Math.max(context.currentTime + 0.015, this.nextStart);
    if (this.item !== item) {
      this.item = item;
      this.itemDuration = 0;
    }
    this.sources.set(source, { start, offset: this.itemDuration, item });
    this.itemDuration += buffer.duration;
    source.onended = () => {
      source.disconnect();
      if (this.sources.delete(source) && !this.sources.size) this.options.speaking(false);
    };
    source.start(start);
    this.nextStart = start + buffer.duration;
  }

  interrupt(report = false) {
    let played: number | undefined;
    for (const [source, chunk] of this.sources) {
      if (report && chunk.item === this.item && played == null) {
        const elapsed = Math.max(0, this.context.currentTime - chunk.start);
        played = chunk.offset + Math.min(source.buffer?.duration || 0, elapsed);
      }
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    if (played != null && this.item) this.options.send({ kind: 'truncate', item: this.item, milliseconds: Math.floor(played * 1000) });
    this.sources.clear();
    this.item = undefined;
    this.itemDuration = 0;
    this.nextStart = 0;
    this.options.speaking(false);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.mute(false);
    this.interrupt();
    this.meter.disconnect();
    void this.context.close().catch(() => {});
  }
}
