import type { VoiceMode } from './messages.js';

export interface SpeechBackend {
  start(): void;
  setMode(mode: VoiceMode, id: number, hotwords?: string[]): void;
  hear(samples: Float32Array, id: number): void;
  flush(id: number): void;
  discard?(id: number): void;
  close(): void;
}

export type SpeechEvents = {
  ready(): void;
  progress(share: number): void;
  words(text: string, final: boolean, mode: VoiceMode, id: number): void;
  flushed(id: number): void;
  failed(reason: 'engine' | 'download' | 'cloud'): void;
};

export function normalizeSpeech(text: string) {
  return text.replace(/<\|[^|>]*\|>/gu, '').replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, '').replace(/\s+/gu, ' ').trim();
}

export async function traditionalConverter() {
  const { Converter } = await import('opencc-js');
  return Converter({ from: 'cn', to: 'tw' });
}

export function rms(samples: Float32Array) {
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  return Math.sqrt(energy / (samples.length || 1));
}

export class Utterance {
  private readonly chunks: Float32Array[] = [];
  length = 0;

  append(samples: Float32Array) {
    const chunk = samples.subarray(0, 960000 - this.length);
    if (chunk.length) this.chunks.push(chunk);
    this.length += chunk.length;
    return chunk;
  }

  audio() {
    const samples = new Float32Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      samples.set(chunk, offset);
      offset += chunk.length;
    }
    return samples;
  }
}
