import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LocalSpeechEngine } from '../preferences.js';
import { normalizeSpeech, rms, traditionalConverter, Utterance } from './speech.js';
import type { VoiceMode } from './messages.js';

/** Runs in its own process, so recognition never delays the pointer or the interface. */
export type ToListener =
  | { type: 'load'; engine: LocalSpeechEngine; folder: string; vadPath: string; traditional: boolean }
  | { type: 'mode'; mode: VoiceMode; id: number; hotwords?: string[] }
  | { type: 'audio'; samples: Float32Array; id: number }
  | { type: 'flush'; id: number };
export type FromListener =
  | { type: 'ready' }
  | { type: 'words'; text: string; final: boolean; mode: VoiceMode; id: number }
  | { type: 'flushed'; id: number }
  | { type: 'failed' };

export { normalizeSpeech };

type Stream = {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
  setOption?(name: string, value: string): void;
};
export interface OfflineEngine {
  createStream(): Stream;
  decode(stream: Stream): void;
  getResult(stream: Stream): { text: string };
}
export interface SpeechVad {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  front(externalBuffer: boolean): { samples: Float32Array; start?: number };
  pop(): void;
  reset(): void;
}

/** Let ONNX Runtime sleep between audio chunks, keeping both threads during inference. */
function cpuProvider() {
  const file = fileURLToPath(new URL('../../app/speech-ort.conf', import.meta.url));
  // sherpa opens this path outside Electron and can exit if it cannot read it.
  if (/\.asar[\\/]/i.test(file) || (process.platform === 'win32' && file.length >= 260)) return 'cpu';
  try {
    const info = lstatSync(file);
    if (info.isFile() && info.size <= 128 && readFileSync(file, 'utf8').replace(/\r?\n$/, '') === 'SessionConfig.session.force_spinning_stop=1') {
      return `cpu:${file}`;
    }
  } catch { /* Optional tuning file missing or unreadable. */ }
  return 'cpu';
}

export function loadListener(engine: LocalSpeechEngine, folder: string, vadPath: string, words: Words, flushed: (id: number) => void) {
  const require = createRequire(import.meta.url);
  const { OfflineRecognizer, Vad }: {
    OfflineRecognizer: new (config: object) => OfflineEngine;
    Vad: new (config: object, seconds: number) => SpeechVad;
  } = require('sherpa-onnx-node');
  const model = engine === 'light' ? {
    senseVoice: { model: join(folder, 'model.int8.onnx'), language: '', useInverseTextNormalization: 1 }, tokens: join(folder, 'tokens.txt'),
  } : {
    qwen3Asr: {
      convFrontend: join(folder, 'conv_frontend.onnx'), encoder: join(folder, 'encoder.int8.onnx'), decoder: join(folder, 'decoder.int8.onnx'),
      tokenizer: join(folder, 'tokenizer'), maxNewTokens: 256, maxTotalLen: 512,
    }, tokens: '',
  };
  const provider = cpuProvider();
  const recognizer = new OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { ...model, numThreads: 2, provider, debug: 0 },
  });
  const vad = new Vad({
    sileroVad: { model: vadPath, threshold: 0.45, minSilenceDuration: 0.65, minSpeechDuration: 0.25, windowSize: 512, maxSpeechDuration: 20 },
    sampleRate: 16000, numThreads: 1, provider, debug: 0,
  }, 30);
  return new Listener(engine, recognizer, vad, words, flushed);
}

export function joinSpeech(left: string, right: string): string {
  left = left.trimEnd();
  right = right.trimStart();
  if (!left || !right || (/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]$/u.test(left) && /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(right))) return left + right;
  return `${left} ${right}`;
}

type Words = (text: string, final: boolean, mode: VoiceMode, id: number) => void;

// SenseVoice re-decodes the entire utterance. Limit previews, not the final recording.
const maxPreviewSamples = 160000;

export class Listener {
  private mode: VoiceMode = 'open';
  private activeId = 0;
  private hotwords = '';
  private live = new Utterance();
  private preRoll: Float32Array[] = [];
  private position = 0;
  private leadEnd = 0;
  private previewAt = 0;
  private lastPreviewMs = 0;
  private previewPending = false;
  private last = '';
  private convert = (text: string) => text;

  constructor(
    private readonly engine: LocalSpeechEngine,
    private readonly recognizer: OfflineEngine,
    private readonly vad: SpeechVad,
    private readonly words: Words,
    private readonly flushed: (id: number) => void,
    private readonly now = () => performance.now(),
  ) {}

  async useTraditional() {
    this.convert = await traditionalConverter();
  }

  setMode(mode: VoiceMode, id: number, hotwords: string[] = []) {
    this.mode = mode;
    this.activeId = id;
    this.hotwords = hotwords.join(',');
    this.position = 0;
    this.vad.reset();
    this.reset();
  }

  private reset() {
    this.live = new Utterance();
    this.preRoll = [];
    this.previewAt = 0;
    this.lastPreviewMs = 0;
    this.previewPending = false;
    this.last = '';
  }

  // Silero can mark the start after the first syllable. Recover only the frames before that offset.
  private withLead({ samples, start }: { samples: Float32Array; start?: number }) {
    if (start === undefined || !this.preRoll.length) return samples;
    const lead = new Utterance();
    for (const frame of this.preRoll) lead.append(frame);
    const count = start - (this.leadEnd - lead.length);
    if (count <= 0 || count > lead.length) return samples;
    const audio = new Float32Array(count + samples.length);
    audio.set(lead.audio().subarray(0, count));
    audio.set(samples, count);
    return audio;
  }

  private decode(samples: Float32Array, final: boolean) {
    const stream = this.recognizer.createStream();
    if (this.engine === 'accurate' && this.hotwords) stream.setOption?.('hotwords', this.hotwords);
    stream.acceptWaveform({ samples, sampleRate: 16000 });
    this.recognizer.decode(stream);
    const text = this.convert(normalizeSpeech(this.recognizer.getResult(stream).text));
    if (text && (final || text !== this.last)) this.words(text, final, this.mode, this.activeId);
    this.last = text;
  }

  hear(samples: Float32Array, id: number, deferPreview = false) {
    if (!id || id !== this.activeId) return;
    if (this.mode === 'ptt') {
      this.live.append(samples);
      if (this.engine === 'accurate') return;
    } else {
      this.position += samples.length;
      this.vad.acceptWaveform(samples);
      while (!this.vad.isEmpty()) {
        // Electron's V8 sandbox cannot wrap a native external ArrayBuffer.
        const segment = this.vad.front(false);
        this.vad.pop();
        this.previewPending = false;
        this.decode(this.withLead(segment), true);
        this.reset();
      }
      if (!this.vad.isDetected()) {
        this.leadEnd = this.position;
        this.preRoll.push(samples);
        if (this.preRoll.length > 8) this.preRoll.shift();
        return;
      }
      if (this.engine === 'accurate') return;
      if (!this.live.length) for (const chunk of this.preRoll.slice(-4)) this.live.append(chunk);
      this.live.append(samples);
      if (this.live.length < 16000) return;
    }
    if (this.live.length > maxPreviewSamples) return;
    // At 16 samples/ms, wait for at least four times the last decode's duration in audio.
    const baseStep = this.mode === 'ptt' ? 14400 : 12800;
    const step = Math.max(baseStep, Math.ceil(this.lastPreviewMs * 4 * 16));
    if (this.live.length - this.previewAt < step || (this.mode === 'ptt' && rms(samples) < 0.004)) return;
    this.previewPending = true;
    if (deferPreview) return true;
    this.runPreview();
  }

  runPreview() {
    if (!this.previewPending || !this.activeId) return;
    this.previewPending = false;
    if (this.live.length > maxPreviewSamples) return;
    this.previewAt = this.live.length;
    const start = this.now();
    this.decode(this.live.audio(), false);
    this.lastPreviewMs = this.now() - start;
  }

  flush(id: number) {
    if (!id || id !== this.activeId || this.mode !== 'ptt') return this.flushed(id);
    this.previewPending = false;
    if (this.live.length >= 1600) {
      const samples = this.live.audio();
      // SenseVoice can hallucinate a filler word on digital silence.
      if (rms(samples) > 0) this.decode(samples, true);
    }
    this.activeId = 0;
    this.reset();
    this.flushed(id);
  }
}

const port = process.parentPort;
if (port) {
  let listener: Listener | undefined;
  let previewTimer: NodeJS.Immediate | undefined;
  const send = (message: FromListener) => port.postMessage(message);
  port.on('message', ({ data }: { data: ToListener }) => {
    void (async () => {
      try {
        if (data.type !== 'audio' && previewTimer) {
          clearImmediate(previewTimer);
          previewTimer = undefined;
        }
        if (data.type === 'load') {
          listener = loadListener(data.engine, data.folder, data.vadPath, (text, final, mode, id) => send({ type: 'words', text, final, mode, id }),
            id => send({ type: 'flushed', id }));
          if (data.traditional) await listener.useTraditional();
          send({ type: 'ready' });
        } else if (data.type === 'audio') {
          if (listener?.hear(data.samples, data.id, true) && !previewTimer) {
            previewTimer = setImmediate(() => {
              previewTimer = undefined;
              try { listener?.runPreview(); } catch { send({ type: 'failed' }); }
            });
          }
        } else if (data.type === 'mode') listener?.setMode(data.mode, data.id, data.hotwords);
        else if (data.type === 'flush') listener?.flush(data.id);
      } catch {
        send({ type: 'failed' });
      }
    })();
  });
}
