import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AgentError } from '../contract.js';
import { home } from '../preferences.js';

const source = 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/';
const files = [
  { name: 'tokens.txt', size: 75756, sha256: '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6' },
  { name: 'decoder.int8.onnx', size: 71664561, sha256: 'f3cca9f77bb9d93c8fcbfb63ae617b6b1ee96818df3aa3b151c40658fe38594f' },
  { name: 'encoder.int8.onnx', size: 165462184, sha256: '81a70226a8934e6ed92aa1d4fc486b428b5398e2f2619ed4897b7294cab90e9a' },
];
export const speechFolder = join(home, 'speech', 'paraformer-zh-en');

async function matches(path: string, sha256: string) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex') === sha256;
}

const sized = async (path: string) => (await stat(path).catch(() => undefined))?.size;

export async function speechReady() {
  const sizes = await Promise.all(files.map(f => sized(join(speechFolder, f.name))));
  return files.every((f, i) => sizes[i] === f.size);
}

/** Downloads the recognizer once. Afterwards speech never leaves this computer. */
export async function fetchSpeech(progress: (share: number) => void, signal: AbortSignal) {
  await mkdir(speechFolder, { recursive: true });
  const total = files.reduce((sum, f) => sum + f.size, 0);
  let received = 0;
  for (const { name, size, sha256 } of files) {
    const path = join(speechFolder, name);
    if (await sized(path) === size) {
      received += size;
      continue;
    }
    const partial = `${path}.part`;
    try {
      const response = await fetch(source + name, { signal });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const count = new Transform({ transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        progress(received / total);
        done(null, chunk);
      } });
      await pipeline(Readable.from(response.body), count, createWriteStream(partial), { signal });
      if (!await matches(partial, sha256)) throw new Error('checksum');
      await rename(partial, path);
    } catch {
      await rm(partial, { force: true });
      signal.throwIfAborted();
      throw new AgentError('speech-download');
    }
  }
}
