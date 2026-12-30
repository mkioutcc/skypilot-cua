import WebSocket from 'ws';
import { z } from 'zod';
import { AgentError } from '../agent-error.js';
import { apiEndpoint } from '../config.js';
import type { VoiceMode } from './messages.js';
import { normalizeSpeech, rms, traditionalConverter, Utterance, type SpeechBackend, type SpeechEvents } from './speech.js';

export type CloudProvider = { baseUrl: string; apiKey: string; model: string };
export const isRealtimeSpeechModel = (model: string) => /realtime/i.test(model);

export function cloudApiRoot(baseUrl: string) {
  const endpoint = apiEndpoint(baseUrl);
  if (/[?#]/.test(endpoint.href)) throw new AgentError('Remove the query or fragment from the speech API address.');
  return endpoint.href.replace(/\/(?:chat\/completions|responses|audio\/transcriptions|realtime)$/, '').replace(/\/+$/, '');
}

const pcm = (sample: number) => Math.round(Math.max(-1, Math.min(1, sample)) * (sample < 0 ? 32768 : 32767));

export function encodeWav16k(samples: Float32Array) {
  const data = new ArrayBuffer(44 + samples.length * 2);
  const wav = Buffer.from(data);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((value, i) => wav.writeInt16LE(pcm(value), 44 + i * 2));
  return wav;
}

export function resample16kTo24k(samples: Float32Array) {
  const output = new Int16Array(Math.round(samples.length * 1.5));
  for (let i = 0; i < output.length; i++) {
    const position = i * 2 / 3;
    const index = Math.floor(position);
    const a = samples[index] ?? 0;
    output[i] = pcm(a + ((samples[index + 1] ?? a) - a) * (position - index));
  }
  return output;
}

/** The capture worklet sends 100 ms frames. Keep the lead-in locally until speech is confirmed. */
export class SpeechGate {
  private preRoll: Float32Array[] = [];
  private segment?: Utterance;
  private speech = 0;
  private silence = 0;

  accept(samples: Float32Array) {
    const volume = rms(samples);
    if (!this.segment) {
      if (volume < 0.015) {
        this.preRoll.push(samples);
        if (this.preRoll.length > 3) this.preRoll.shift();
        return;
      }
      this.segment = new Utterance();
      for (const frame of this.preRoll) this.segment.append(frame);
      this.preRoll = [];
      this.speech = this.silence = 0;
    }
    this.segment.append(samples);
    if (volume < 0.008) this.silence += samples.length;
    else {
      this.speech += samples.length;
      this.silence = 0;
    }
    if (this.silence < 13600 && this.segment.length < 400000) return;
    const finished = this.segment;
    this.segment = undefined;
    if (this.speech >= 4800) return finished.audio();
  }
}

async function transcribe(provider: CloudProvider, samples: Float32Array, prompt: string, signal: AbortSignal, probe = false) {
  const url = `${cloudApiRoot(provider.baseUrl)}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', new Blob([encodeWav16k(samples)], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', provider.model);
  if (prompt) form.append('prompt', prompt);
  try {
    const response = await fetch(url, {
      method: 'POST', body: form, headers: { Authorization: `Bearer ${provider.apiKey}` }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    });
    if (!response.ok) throw new AgentError(`Speech API returned HTTP ${response.status}. Check the address, key and model.`);
    const body = await response.text();
    if (probe) return '';
    if (!response.headers.get('content-type')?.includes('json') && !body.trimStart().startsWith('{')) {
      if (/^\s*</.test(body) && !/^\s*<\|/.test(body)) throw new AgentError('Expected a transcript. Check the speech API address.');
      return body;
    }
    return z.object({ text: z.string() }).parse(JSON.parse(body)).text;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError('No valid transcript received. Check the speech API address and connection.');
  }
}

const message = z.object({
  type: z.string(), session: z.object({ type: z.string().optional() }).optional(),
  error: z.object({ param: z.string().nullish(), message: z.string().optional() }).optional(),
  delta: z.string().optional(), transcript: z.string().optional(), item_id: z.string().optional(),
});
type Callbacks = { ready(): void; delta(text: string): void; completed(text: string): void; failed(error: AgentError): void };

/** A connection has one input buffer. Do not append the next press until the previous commit completes. */
class Realtime {
  private socket?: WebSocket;
  private session?: 'transcription' | 'realtime';
  private callbacks?: Callbacks;
  private timeout?: NodeJS.Timeout;
  private prompt = '';
  private supportsPrompt = true;
  private updating = false;
  private committed = false;
  private item?: string;
  private partial = '';

  constructor(private readonly provider: CloudProvider) {}

  begin(prompt: string, callbacks: Callbacks) {
    this.callbacks = callbacks;
    this.committed = false;
    this.item = undefined;
    this.partial = '';
    const next = this.supportsPrompt ? prompt : '';
    if (this.session && this.socket?.readyState === WebSocket.OPEN) {
      if (next === this.prompt) return callbacks.ready();
      this.prompt = next;
      return this.update();
    }
    this.prompt = prompt;
    this.supportsPrompt = true;
    const url = new URL(`${cloudApiRoot(this.provider.baseUrl)}/realtime?intent=transcription`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    this.arm();
    try {
      const socket = this.socket = new WebSocket(url, { headers: { Authorization: `Bearer ${this.provider.apiKey}` } });
      const lost = () => { if (this.socket === socket) this.fail(); };
      socket.on('error', lost).on('close', lost);
      socket.on('message', data => {
        if (this.socket !== socket || !this.callbacks) return;
        try {
          this.receive(message.parse(JSON.parse(data.toString())));
        } catch {
          this.fail();
        }
      });
    } catch {
      this.fail();
    }
  }

  private arm() {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.fail('Speech API timed out. Check the connection and try again.'), 25000);
  }

  private send(event: object) {
    this.socket?.send(JSON.stringify(event));
  }

  private update() {
    this.updating = true;
    this.arm();
    this.send({ type: 'session.update', session: { type: this.session, audio: { input: {
      format: { type: 'audio/pcm', rate: 24000 }, turn_detection: null,
      transcription: { model: this.provider.model, ...(this.prompt && { prompt: this.prompt }) },
    } } } });
  }

  private receive(event: z.infer<typeof message>) {
    const callbacks = this.callbacks;
    if (!callbacks) return;
    switch (event.type) {
      case 'session.created': case 'transcription_session.created':
        this.session = event.session?.type === 'transcription' ? 'transcription' : 'realtime';
        return this.update();
      case 'error':
        if (this.updating && this.prompt && /prompt/i.test(`${event.error?.message} ${event.error?.param}`)) {
          this.supportsPrompt = false;
          this.prompt = '';
          return this.update();
        }
        return this.fail();
      case 'session.updated': case 'transcription_session.updated':
        if (!this.updating) return;
        this.updating = false;
        clearTimeout(this.timeout);
        return callbacks.ready();
      case 'input_audio_buffer.committed':
        this.item = event.item_id;
        return;
    }
    if (this.updating || !this.session || (this.item && event.item_id && this.item !== event.item_id)) return;
    switch (event.type) {
      case 'conversation.item.input_audio_transcription.delta':
        this.partial += event.delta ?? '';
        return callbacks.delta(this.partial);
      case 'conversation.item.input_audio_transcription.completed':
        if (!this.committed) return;
        clearTimeout(this.timeout);
        this.callbacks = undefined;
        return callbacks.completed(event.transcript ?? this.partial);
      case 'conversation.item.input_audio_transcription.failed': return this.fail();
    }
  }

  append(samples: Float32Array) {
    const audio = Buffer.from(resample16kTo24k(samples).buffer);
    for (let i = 0; i < audio.length; i += 48000) {
      this.send({ type: 'input_audio_buffer.append', audio: audio.subarray(i, i + 48000).toString('base64') });
    }
  }

  commit() {
    this.committed = true;
    this.arm();
    this.send({ type: 'input_audio_buffer.commit' });
  }

  private fail(detail = 'Realtime speech failed. Check the speech API address, key and model.') {
    const callbacks = this.callbacks;
    this.close();
    callbacks?.failed(new AgentError(detail));
  }

  close() {
    clearTimeout(this.timeout);
    this.callbacks = undefined;
    this.session = undefined;
    this.updating = false;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }
}

export async function testCloudSpeech(provider: CloudProvider) {
  const start = performance.now();
  if (isRealtimeSpeechModel(provider.model)) {
    const socket = new Realtime(provider);
    try {
      await new Promise<void>((resolve, reject) => socket.begin('', { ready: resolve, delta() {}, completed() {}, failed: reject }));
    } finally {
      socket.close();
    }
  } else await transcribe(provider, new Float32Array(8000), '', new AbortController().signal, true);
  return performance.now() - start;
}

type Turn = { mode: VoiceMode; id: number; prompt: string; recording: Utterance; released: boolean; streaming: boolean };

export class CloudSpeechBackend implements SpeechBackend {
  private readonly lifetime = new AbortController();
  private request?: AbortController;
  private provider?: CloudProvider;
  private socket?: Realtime;
  private convert = (text: string) => text;
  private gate = new SpeechGate();
  private active?: Turn;
  private readonly queue: Turn[] = [];

  constructor(
    private readonly connect: () => Promise<CloudProvider>,
    private readonly traditional: boolean,
    private readonly events: SpeechEvents,
  ) {}

  async start() {
    try {
      this.provider = await this.connect();
      cloudApiRoot(this.provider.baseUrl);
      if (this.traditional) this.convert = await traditionalConverter();
      if (this.lifetime.signal.aborted) return;
      if (isRealtimeSpeechModel(this.provider.model)) this.socket = new Realtime(this.provider);
      this.events.ready();
    } catch {
      this.fail();
    }
  }

  setMode(mode: VoiceMode, id: number, hotwords: string[] = []) {
    this.gate = new SpeechGate();
    const prompt = [...hotwords, ...(this.traditional ? ['繁體中文'] : [])].join(',');
    this.active = { mode, id, prompt, recording: new Utterance(), released: false, streaming: false };
    if (mode === 'ptt' && this.socket) this.enqueue(this.active);
  }

  hear(samples: Float32Array, id: number) {
    const turn = this.active;
    if (!turn || turn.id !== id) return;
    if (turn.mode === 'open') {
      const speech = this.gate.accept(samples);
      if (!speech) return;
      const recording = new Utterance();
      recording.append(speech);
      this.enqueue({ ...turn, recording, released: true });
    } else {
      const chunk = turn.recording.append(samples);
      if (turn.streaming) this.socket?.append(chunk);
    }
  }

  flush(id: number) {
    const turn = this.active;
    if (turn?.id !== id || turn.mode !== 'ptt') return this.events.flushed(id);
    this.active = undefined;
    turn.released = true;
    if (!this.socket) this.enqueue(turn);
    else if (turn.streaming) this.commit(turn);
  }

  discard(id: number) {
    if (this.active?.id === id) this.active = undefined;
    const running = this.queue[0]?.id === id;
    for (let i = this.queue.length - 1; i >= 0; --i) {
      if (this.queue[i]?.id === id) this.queue.splice(i, 1);
    }
    if (!running) return;
    this.request?.abort();
    this.socket?.close();
    if (this.queue[0]) this.run(this.queue[0]);
  }

  private enqueue(turn: Turn) {
    if (this.queue.push(turn) === 1) this.run(turn);
  }

  private commit(turn: Turn) {
    if (turn.recording.length >= 1600) return this.socket?.commit();
    // Discard an incomplete input buffer before another press can append to it.
    this.socket?.close();
    queueMicrotask(() => this.finish(turn, ''));
  }

  private run(turn: Turn) {
    if (!this.provider) return;
    if (this.socket) {
      this.socket.begin(turn.prompt, {
        ready: () => {
          turn.streaming = true;
          this.socket?.append(turn.recording.audio());
          if (turn.released) this.commit(turn);
        },
        delta: text => this.words(turn, text, false), completed: text => this.finish(turn, text), failed: () => this.fail(),
      });
    } else {
      if (turn.recording.length < 1600) return queueMicrotask(() => this.finish(turn, ''));
      const request = this.request = new AbortController();
      void transcribe(this.provider, turn.recording.audio(), turn.prompt, request.signal)
        .then(text => this.finish(turn, text), () => { if (!request.signal.aborted) this.fail(); });
    }
  }

  private words(turn: Turn, text: string, final: boolean) {
    const result = this.convert(normalizeSpeech(text));
    if (result || (final && turn.mode === 'open')) this.events.words(result, final, turn.mode, turn.id);
  }

  private finish(turn: Turn, text: string) {
    if (this.queue[0] !== turn) return;
    this.queue.shift();
    this.words(turn, text, true);
    if (turn.mode === 'ptt') this.events.flushed(turn.id);
    if (this.queue[0]) this.run(this.queue[0]);
  }

  private fail() {
    if (this.lifetime.signal.aborted) return;
    const pending = this.queue.filter(turn => turn.mode === 'ptt' && turn.released);
    this.close();
    this.events.failed('cloud');
    for (const turn of pending) this.events.flushed(turn.id);
  }

  close() {
    this.lifetime.abort();
    this.request?.abort();
    this.socket?.close();
    this.queue.length = 0;
    this.active = undefined;
  }
}
