/** Collects a tenth of a second of sound at a time. */
declare const registerProcessor: (name: string, processor: unknown) => void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

export type CapturePacket = { id: number; samples: Float32Array } | { id: number; type: 'flushed' };

class Collector extends AudioWorkletProcessor {
  private readonly samples = new Float32Array(1600);
  private filled = 0;
  private id = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.type === 'start') {
        // A reused microphone may still hold the end of the previous recording.
        this.filled = 0;
        this.id = data.id;
      } else if (data.type === 'flush') {
        if (data.id === this.id) {
          if (this.filled) this.send();
          this.id = 0;
        }
        this.port.postMessage({ type: 'flushed', id: data.id });
      }
    };
  }

  private send() {
    this.port.postMessage({ id: this.id, samples: this.samples.slice(0, this.filled) });
    this.filled = 0;
  }

  process([input]: Float32Array[][]) {
    if (!this.id) return true;
    const channel = input?.[0];
    if (channel) for (const value of channel) {
      this.samples[this.filled++] = value;
      if (this.filled === this.samples.length) this.send();
    }
    return true;
  }
}
registerProcessor('collector', Collector);
