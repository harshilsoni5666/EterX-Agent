/* global AudioWorkletProcessor, registerProcessor, sampleRate */

const OUTPUT_RATE = 16000;
const PACKET_SAMPLES = 1024;
const INTEGER_RATIO = sampleRate % OUTPUT_RATE === 0 ? sampleRate / OUTPUT_RATE : 0;

class DictationProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.revision = processorOptions.revision;
    this.packet = new Int16Array(PACKET_SAMPLES);
    this.length = 0;
    this.energy = 0;
    this.weight = 0;
    this.sum = 0;
    this.finishing = false;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'reset') {
        this.revision = data.revision;
        this.length = 0;
        this.energy = 0;
        this.weight = 0;
        this.sum = 0;
      } else if (data.type === 'finish') {
        this.finishing = true;
        if (this.weight) this.writeSample(this.sum / this.weight);
        this.sendPacket();
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }

  writeSample(value) {
    const sample = Math.max(-1, Math.min(1, value));
    this.energy += sample * sample;
    this.packet[this.length++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
    if (this.length === PACKET_SAMPLES) this.sendPacket();
  }

  sendPacket() {
    if (this.length === 0) return;
    const pcm = this.length === PACKET_SAMPLES ? this.packet : this.packet.slice(0, this.length);
    const rms = Math.sqrt(this.energy / this.length);
    this.port.postMessage({ type: 'audio', revision: this.revision, pcm: pcm.buffer, rms }, [pcm.buffer]);
    if (!this.finishing) this.packet = new Int16Array(PACKET_SAMPLES);
    this.length = 0;
    this.energy = 0;
  }

  process(inputs) {
    if (this.finishing) return false;
    const channel = inputs[0]?.[0];
    if (!channel) return true;

    // At 48 kHz each output is exactly three inputs, even across render quanta.
    if (INTEGER_RATIO) {
      for (let i = 0; i < channel.length; i++) {
        this.sum += channel[i];
        if (++this.weight === INTEGER_RATIO) {
          this.writeSample(this.sum / INTEGER_RATIO);
          this.sum = 0;
          this.weight = 0;
        }
      }
      return true;
    }

    // Carry fractional input weights across packets for rates such as 44.1 kHz.
    for (let i = 0; i < channel.length; i++) {
      const value = channel[i];
      let remaining = OUTPUT_RATE;
      while (remaining > 0) {
        const portion = Math.min(remaining, sampleRate - this.weight);
        this.sum += value * portion;
        this.weight += portion;
        remaining -= portion;
        if (this.weight >= sampleRate) {
          this.writeSample(this.sum / sampleRate);
          this.sum = 0;
          this.weight = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('eterx-dictation', DictationProcessor);
