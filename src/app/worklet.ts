/** Collects a tenth of a second of sound at a time. */
declare const registerProcessor: (name: string, processor: unknown) => void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

class Collector extends AudioWorkletProcessor {
  private readonly samples = new Float32Array(1600);
  private filled = 0;

  process([input]: Float32Array[][]) {
    const channel = input?.[0];
    if (channel) for (const value of channel) {
      this.samples[this.filled++] = value;
      if (this.filled === this.samples.length) {
        this.port.postMessage(this.samples.slice());
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor('collector', Collector);
export {};
