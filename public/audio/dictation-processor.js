/* global AudioWorkletProcessor, registerProcessor, sampleRate */

class DictationProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.revision = processorOptions.revision;
    this.rate = processorOptions.liveRate === 24000 ? 24000 : 16000;
    // 40 ms of PCM per live packet. Offline dictation keeps its original batching.
    this.packetSize = processorOptions.liveRate ? this.rate / 25 : 1024;
    this.ratio = sampleRate % this.rate === 0 ? sampleRate / this.rate : 0;
    this.packet = new Int16Array(this.packetSize);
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
    if (this.length === this.packetSize) this.sendPacket();
  }

  sendPacket() {
    if (this.length === 0) return;
    const pcm = this.length === this.packetSize ? this.packet : this.packet.slice(0, this.length);
    const rms = Math.sqrt(this.energy / this.length);
    this.port.postMessage({ type: 'audio', revision: this.revision, pcm: pcm.buffer, rms }, [pcm.buffer]);
    if (!this.finishing) this.packet = new Int16Array(this.packetSize);
    this.length = 0;
    this.energy = 0;
  }

  process(inputs) {
    if (this.finishing) return false;
    const channel = inputs[0]?.[0];
    if (!channel) return true;

    // Keep integral ratios fast even across render quanta.
    if (this.ratio) {
      for (let i = 0; i < channel.length; i++) {
        this.sum += channel[i];
        if (++this.weight === this.ratio) {
          this.writeSample(this.sum / this.ratio);
          this.sum = 0;
          this.weight = 0;
        }
      }
      return true;
    }

    // Carry fractional input weights across packets for rates such as 44.1 kHz.
    for (let i = 0; i < channel.length; i++) {
      const value = channel[i];
      let remaining = this.rate;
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
