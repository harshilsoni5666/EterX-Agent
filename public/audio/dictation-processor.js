/* global AudioWorkletProcessor, registerProcessor, sampleRate */

const OUTPUT_RATE = 16000;
const PACKET_SAMPLES = 1024;

class DictationProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.revision = processorOptions.revision;
    this.packet = new Int16Array(PACKET_SAMPLES);
    this.length = 0;
    this.weight = 0;
    this.sum = 0;
    this.finishing = false;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'reset') {
        this.revision = data.revision;
        this.length = 0;
        this.weight = 0;
        this.sum = 0;
      } else if (data.type === 'finish') {
        this.finishing = true;
        this.sendPacket();
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }

  sendPacket() {
    if (this.length === 0) return;
    const pcm = this.length === PACKET_SAMPLES ? this.packet : this.packet.slice(0, this.length);
    this.port.postMessage({ type: 'audio', revision: this.revision, pcm: pcm.buffer }, [pcm.buffer]);
    this.packet = new Int16Array(PACKET_SAMPLES);
    this.length = 0;
  }

  process(inputs) {
    if (this.finishing) return false;
    const channel = inputs[0]?.[0];
    if (!channel) return true;

    // The render context follows the device sample rate. Carry a weighted
    // sample across render quanta so 44.1 kHz and 48 kHz both produce 16 kHz.
    for (const value of channel) {
      let remaining = OUTPUT_RATE;
      while (remaining > 0) {
        const portion = Math.min(remaining, sampleRate - this.weight);
        this.sum += value * portion;
        this.weight += portion;
        remaining -= portion;
        if (this.weight === sampleRate) {
          const sample = Math.max(-1, Math.min(1, this.sum / sampleRate));
          this.packet[this.length++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
          this.sum = 0;
          this.weight = 0;
          if (this.length === PACKET_SAMPLES) this.sendPacket();
        }
      }
    }
    return true;
  }
}

registerProcessor('eterx-dictation', DictationProcessor);
