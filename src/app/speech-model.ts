import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AgentError } from '../contract.js';
import { home, type LocalSpeechEngine } from '../preferences.js';

type Asset = { name: string; size: number; sha256: string };
const models = {
  light: {
    folder: 'sense-voice-zh-en',
    source: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/',
    files: [
      { name: 'tokens.txt', size: 315894, sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc' },
      { name: 'model.int8.onnx', size: 239233841, sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' },
    ],
  },
  accurate: {
    folder: 'qwen3-asr-0.6b',
    source: 'https://huggingface.co/csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25/resolve/main/',
    files: [
      { name: 'tokenizer/tokenizer_config.json', size: 12487, sha256: '4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c' },
      { name: 'tokenizer/merges.txt', size: 1671853, sha256: '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5' },
      { name: 'tokenizer/vocab.json', size: 2776833, sha256: 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910' },
      { name: 'conv_frontend.onnx', size: 44148281, sha256: 'd22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e' },
      { name: 'encoder.int8.onnx', size: 182491662, sha256: '60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9' },
      { name: 'decoder.int8.onnx', size: 755914231, sha256: '4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771' },
    ],
  },
} satisfies Record<LocalSpeechEngine, { folder: string; source: string; files: Asset[] }>;

export function speechPaths(engine: LocalSpeechEngine) {
  const model = models[engine];
  const folder = join(home, 'speech', model.folder);
  const vadPath = join(home, 'speech', 'vad', 'silero_vad.onnx');
  const files = [
    { path: vadPath, url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
      size: 643854, sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6' },
    ...model.files.map(({ name, size, sha256 }) => ({ path: join(folder, name), url: model.source + name, size, sha256 })),
  ];
  return { folder, vadPath, files, totalBytes: files.reduce((sum, f) => sum + f.size, 0) };
}

const sized = async (path: string) => (await stat(path).catch(() => undefined))?.size;

export async function speechReady(engine: LocalSpeechEngine) {
  const { files } = speechPaths(engine);
  return (await Promise.all(files.map(async f => await sized(f.path) === f.size))).every(Boolean);
}

export async function fetchSpeech(engine: LocalSpeechEngine, progress: (share: number) => void, signal: AbortSignal) {
  const { files, totalBytes } = speechPaths(engine);
  let received = 0;
  for (const { path, url, size, sha256 } of files) {
    signal.throwIfAborted();
    if (await sized(path) === size) {
      received += size;
      progress(received / totalBytes);
      continue;
    }
    const partial = `${path}.${randomUUID()}.part`;
    try {
      await mkdir(dirname(path), { recursive: true });
      const response = await fetch(url, { signal });
      if (!response.ok || !response.body || !response.url.startsWith('https:')) throw new Error('download');
      const hash = createHash('sha256');
      let bytes = 0;
      const count = new Transform({ transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > size) return done(new Error('size'));
        hash.update(chunk);
        progress((received + bytes) / totalBytes);
        done(null, chunk);
      } });
      await pipeline(Readable.from(response.body), count, createWriteStream(partial), { signal });
      if (bytes !== size || hash.digest('hex') !== sha256) throw new Error('checksum');
      signal.throwIfAborted();
      await rename(partial, path);
      received += bytes;
    } catch {
      await rm(partial, { force: true });
      signal.throwIfAborted();
      throw new AgentError('speech-download');
    }
  }
}
