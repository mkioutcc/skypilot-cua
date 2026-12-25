import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { VoiceMode } from './messages.js';

/** Runs in its own process, so recognition never delays the pointer or the interface. */
export type ToListener =
  | { type: 'load'; folder: string; traditional: boolean }
  | { type: 'mode'; mode: VoiceMode }
  | { type: 'audio'; samples: Float32Array }
  | { type: 'flush' }
  | { type: 'reset' };
export type FromListener =
  | { type: 'ready' }
  | { type: 'words'; text: string; final: boolean; mode: VoiceMode }
  | { type: 'flushed' }
  | { type: 'failed' };

type Stream = { acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void };
type Recognizer = {
  createStream(): Stream; isReady(stream: Stream): boolean; decode(stream: Stream): void; isEndpoint(stream: Stream): boolean;
  reset(stream: Stream): void; getResult(stream: Stream): { text: string };
};

function loadRecognizer(folder: string) {
  const require = createRequire(import.meta.url);
  const { OnlineRecognizer }: { OnlineRecognizer: new (config: object) => Recognizer } = require('sherpa-onnx-node');
  return new OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { paraformer: { encoder: join(folder, 'encoder.int8.onnx'), decoder: join(folder, 'decoder.int8.onnx') }, tokens: join(folder, 'tokens.txt'), numThreads: 2, provider: 'cpu', debug: 0 },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1, rule1MinTrailingSilence: 2.4, rule2MinTrailingSilence: 0.9, rule3MinUtteranceLength: 30,
  });
}

export function joinSpeech(left: string, right: string): string {
  left = left.trimEnd();
  right = right.trimStart();
  if (!left || !right || (/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]$/u.test(left) && /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(right))) return left + right;
  return `${left} ${right}`;
}

export class Listener {
  private stream: Stream;
  private mode: VoiceMode = 'open';
  private buffered = '';
  private last = '';
  private convert = (text: string) => text;

  constructor(
    folder: string,
    private readonly words: (text: string, final: boolean, mode: VoiceMode) => void,
    private readonly recognizer: Recognizer = loadRecognizer(folder),
    private readonly flushed: () => void = () => {},
  ) {
    this.stream = recognizer.createStream();
  }

  async useTraditional() {
    const { Converter } = await import('opencc-js');
    this.convert = Converter({ from: 'cn', to: 'tw' });
  }

  setMode(mode: VoiceMode) {
    this.mode = mode;
    this.reset();
  }

  private decode(samples: Float32Array) {
    this.stream.acceptWaveform({ samples, sampleRate: 16000 });
    while (this.recognizer.isReady(this.stream)) this.recognizer.decode(this.stream);
    // Chinese can come out with gaps between characters.
    const { text } = this.recognizer.getResult(this.stream);
    const lower = text.toLowerCase().replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, '').replace(/\s+/g, ' ').trim();
    return this.convert(lower);
  }

  hear(samples: Float32Array) {
    const text = this.decode(samples);
    const ended = this.recognizer.isEndpoint(this.stream);
    if (this.mode === 'ptt') {
      // An endpoint restarts the decoder, not the user's sentence.
      const combined = joinSpeech(this.buffered, text);
      if (ended && text) this.buffered = combined;
      if (combined && combined !== this.last) this.words(combined, false, 'ptt');
      this.last = combined;
    } else {
      if (text && (ended || text !== this.last)) this.words(text, ended, 'open');
      this.last = ended ? '' : text;
    }
    if (ended) this.recognizer.reset(this.stream);
  }

  flush() {
    // Give the streaming decoder enough right context to emit the final syllables.
    const text = joinSpeech(this.buffered, this.decode(new Float32Array(6400)));
    this.reset();
    if (text) this.words(text, true, 'ptt');
    this.flushed();
  }

  reset() {
    this.stream = this.recognizer.createStream();
    this.buffered = this.last = '';
  }
}

const port = process.parentPort as Electron.ParentPort | undefined;
if (port) {
  let listener: Listener | undefined;
  const send = (message: FromListener) => port.postMessage(message);
  port.on('message', ({ data }: { data: ToListener }) => {
    void (async () => {
      try {
        if (data.type === 'load') {
          listener = new Listener(data.folder, (text, final, mode) => send({ type: 'words', text, final, mode }), undefined, () => send({ type: 'flushed' }));
          if (data.traditional) await listener.useTraditional();
          send({ type: 'ready' });
        } else if (data.type === 'audio') listener?.hear(data.samples);
        else if (data.type === 'mode') listener?.setMode(data.mode);
        else if (data.type === 'flush') listener?.flush();
        else listener?.reset();
      } catch {
        send({ type: 'failed' });
      }
    })();
  });
}
