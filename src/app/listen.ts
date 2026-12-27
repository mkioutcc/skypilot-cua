import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VoiceMode } from './messages.js';

/** Runs in its own process, so recognition never delays the pointer or the interface. */
export type ToListener =
  | { type: 'load'; folder: string; traditional: boolean }
  | { type: 'mode'; mode: VoiceMode; id: number }
  | { type: 'audio'; samples: Float32Array; id: number }
  | { type: 'flush'; id: number };
export type FromListener =
  | { type: 'ready' }
  | { type: 'words'; text: string; final: boolean; mode: VoiceMode; id: number }
  | { type: 'flushed'; id: number }
  | { type: 'failed' };

type Stream = {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
  setOption(name: string, value: string): void;
};
type Recognizer = {
  createStream(): Stream; isReady(stream: Stream): boolean; decode(stream: Stream): void; isEndpoint(stream: Stream): boolean;
  reset(stream: Stream): void; getResult(stream: Stream): { text: string };
};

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

function loadRecognizer(folder: string) {
  const require = createRequire(import.meta.url);
  const { OnlineRecognizer }: { OnlineRecognizer: new (config: object) => Recognizer } = require('sherpa-onnx-node');
  return new OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { paraformer: { encoder: join(folder, 'encoder.int8.onnx'), decoder: join(folder, 'decoder.int8.onnx') }, tokens: join(folder, 'tokens.txt'), numThreads: 2, provider: cpuProvider(), debug: 0 },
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
  private activeId = 0;
  private buffered = '';
  private last = '';
  private convert = (text: string) => text;

  constructor(
    folder: string,
    private readonly words: (text: string, final: boolean, mode: VoiceMode, id: number) => void,
    private readonly recognizer: Recognizer = loadRecognizer(folder),
    private readonly flushed: (id: number) => void = () => {},
  ) {
    this.stream = recognizer.createStream();
  }

  async useTraditional() {
    const { Converter } = await import('opencc-js');
    this.convert = Converter({ from: 'cn', to: 'tw' });
  }

  setMode(mode: VoiceMode, id: number) {
    this.mode = mode;
    this.activeId = id;
    this.reset();
  }

  private decode(samples: Float32Array) {
    this.stream.acceptWaveform({ samples, sampleRate: 16000 });
    while (this.recognizer.isReady(this.stream)) this.recognizer.decode(this.stream);
    // Chinese can come out with gaps between characters.
    const { text } = this.recognizer.getResult(this.stream);
    const lower = text.toLowerCase().replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, '').replace(/\s+/g, ' ').trim();
    // Keep the original characters across PTT pauses. A word such as 头发
    // can span decoder endpoints and needs both halves to become 頭髮.
    return this.mode === 'ptt' ? lower : this.convert(lower);
  }

  hear(samples: Float32Array, id: number) {
    if (id !== this.activeId) return;
    const text = this.decode(samples);
    const ended = this.recognizer.isEndpoint(this.stream);
    if (this.mode === 'ptt') {
      // An endpoint restarts the decoder, not the user's sentence.
      const combined = joinSpeech(this.buffered, text);
      if (ended && text) this.buffered = combined;
      if (combined && combined !== this.last) this.words(this.convert(combined), false, 'ptt', id);
      this.last = combined;
    } else {
      if (text && (ended || text !== this.last)) this.words(text, ended, 'open', id);
      this.last = ended ? '' : text;
    }
    if (ended) this.recognizer.reset(this.stream);
  }

  flush(id: number) {
    if (id !== this.activeId) return this.flushed(id);
    // Paraformer otherwise waits for a full chunk, even after inputFinished().
    // This stream is discarded on release, so a later press starts in streaming mode.
    this.stream.setOption('is_final', '1');
    // Give the streaming decoder enough right context to emit the final syllables.
    const text = joinSpeech(this.buffered, this.decode(new Float32Array(6400)));
    if (text) this.words(this.convert(text), true, 'ptt', id);
    this.activeId = 0;
    this.reset();
    this.flushed(id);
  }

  private reset() {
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
          listener = new Listener(data.folder, (text, final, mode, id) => send({ type: 'words', text, final, mode, id }),
            undefined, id => send({ type: 'flushed', id }));
          if (data.traditional) await listener.useTraditional();
          send({ type: 'ready' });
        } else if (data.type === 'audio') listener?.hear(data.samples, data.id);
        else if (data.type === 'mode') listener?.setMode(data.mode, data.id);
        else if (data.type === 'flush') listener?.flush(data.id);
      } catch {
        send({ type: 'failed' });
      }
    })();
  });
}
