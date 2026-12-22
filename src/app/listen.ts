import { createRequire } from 'node:module';
import { join } from 'node:path';

/** Runs in its own process, so recognition never delays the pointer or the interface. */
export type ToListener = { type: 'load'; folder: string; traditional: boolean } | { type: 'audio'; samples: Float32Array } | { type: 'reset' };
export type FromListener = { type: 'ready' } | { type: 'words'; text: string; final: boolean } | { type: 'failed' };

type Stream = { acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void };
type Recognizer = {
  createStream(): Stream; isReady(stream: Stream): boolean; decode(stream: Stream): void; isEndpoint(stream: Stream): boolean;
  reset(stream: Stream): void; getResult(stream: Stream): { text: string };
};
const require = createRequire(import.meta.url);
const { OnlineRecognizer }: { OnlineRecognizer: new (config: object) => Recognizer } = require('sherpa-onnx-node');

export class Listener {
  private readonly recognizer: Recognizer;
  private stream: Stream;
  private last = '';
  private convert = (text: string) => text;

  constructor(folder: string, private readonly words: (text: string, final: boolean) => void) {
    this.recognizer = new OnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: { paraformer: { encoder: join(folder, 'encoder.int8.onnx'), decoder: join(folder, 'decoder.int8.onnx') }, tokens: join(folder, 'tokens.txt'), numThreads: 2, provider: 'cpu', debug: 0 },
      decodingMethod: 'greedy_search',
      enableEndpoint: 1, rule1MinTrailingSilence: 2.4, rule2MinTrailingSilence: 0.9, rule3MinUtteranceLength: 30,
    });
    this.stream = this.recognizer.createStream();
  }

  async useTraditional() {
    const { Converter } = await import('opencc-js');
    this.convert = Converter({ from: 'cn', to: 'tw' });
  }

  /** Chinese can come out with gaps between characters. */
  private tidy(text: string) {
    const lower = text.toLowerCase().replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, '').replace(/\s+/g, ' ').trim();
    return this.convert(lower);
  }

  hear(samples: Float32Array) {
    this.stream.acceptWaveform({ samples, sampleRate: 16000 });
    while (this.recognizer.isReady(this.stream)) this.recognizer.decode(this.stream);
    const text = this.tidy(this.recognizer.getResult(this.stream).text);
    const ended = this.recognizer.isEndpoint(this.stream);
    if (text && (ended || text !== this.last)) this.words(text, ended);
    this.last = ended ? '' : text;
    if (ended) this.recognizer.reset(this.stream);
  }

  reset() {
    this.stream = this.recognizer.createStream();
    this.last = '';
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
          listener = new Listener(data.folder, (text, final) => send({ type: 'words', text, final }));
          if (data.traditional) await listener.useTraditional();
          send({ type: 'ready' });
        } else if (data.type === 'audio') listener?.hear(data.samples);
        else listener?.reset();
      } catch {
        send({ type: 'failed' });
      }
    })();
  });
}
