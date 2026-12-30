import type { LocalSpeechEngine } from '../preferences.js';
import { CloudSpeechBackend, type CloudProvider } from './cloud-speech.js';
import { LocalSpeechBackend } from './local-speech.js';
import type { Microphone, VoiceMode } from './messages.js';
import type { SpeechBackend, SpeechEvents } from './speech.js';

export type SpeechConfig = { engine: LocalSpeechEngine } | { engine: 'cloud'; connect: () => Promise<CloudProvider> };
const decodeMs = { light: 5000, accurate: 25000, cloud: 15000 };

type Events = { state: (mic: Microphone) => void; words: (text: string, final: boolean, mode: VoiceMode) => void };

export class Voice {
  private backend?: SpeechBackend;
  private ready = false;
  private rest?: NodeJS.Timeout;
  private mode: 'off' | VoiceMode = 'off';
  private returnToOpen = false;
  private cancelledThrough = 0;
  private nextId = 0;
  private activeId = 0;
  private audioTargetId = 0;
  private readonly flushing = new Map<number, {
    audioTimer?: NodeJS.Timeout; decodeTimer?: NodeJS.Timeout; receivedFinal: boolean;
  }>();

  constructor(
    private readonly traditional: boolean,
    private readonly events: Events,
    private config: SpeechConfig = { engine: 'light' },
    private readonly hotwords?: () => string[],
  ) {}

  configure(config: SpeechConfig) {
    if (this.config.engine === config.engine && (config.engine !== 'cloud' ||
        (this.config.engine === 'cloud' && this.config.connect === config.connect))) return;
    const active = this.listening;
    this.close();
    this.config = config;
    if (active) this.events.state({ state: 'off' });
  }

  get listening() {
    return this.mode !== 'off';
  }

  get open() {
    return this.mode === 'open' || this.returnToOpen;
  }

  cancelPtt() {
    if (this.mode !== 'ptt') return false;
    // A pending press may not have an id yet. Keep cancelling until a new press starts.
    this.cancelledThrough = Infinity;
    if (this.activeId) this.backend?.discard?.(this.activeId);
    for (const id of this.flushing.keys()) {
      this.backend?.discard?.(id);
      if (this.config.engine === 'cloud') queueMicrotask(() => this.finishFlush(id));
    }
    return true;
  }

  start() {
    if (this.mode === 'ptt') this.returnToOpen = true;
    else if (this.mode === 'off') this.activate('open');
  }

  // An empty final cancels only an unfinished open-mic request, including its start timer.
  private interruptOpen() {
    if (this.mode !== 'open' || !this.activeId) return;
    this.backend?.discard?.(this.activeId);
    this.events.words('', true, 'open');
  }

  stop() {
    this.returnToOpen = false;
    if (this.cancelPtt()) return;
    if (this.mode !== 'open') return;
    if (!this.ready) this.close();
    else this.interruptOpen();
    this.idle();
  }

  startPtt() {
    if (this.mode === 'ptt' && (this.activeId || !this.ready)) return;
    if (this.mode === 'open') this.returnToOpen = true;
    this.interruptOpen();
    // Queue the previous decode before switching the listener to this press.
    if (this.cancelledThrough === Infinity) this.cancelledThrough = this.nextId;
    if (this.flushing.has(this.audioTargetId)) this.flushedAudio(this.audioTargetId);
    this.activate('ptt');
  }

  endPtt() {
    if (this.mode !== 'ptt') return;
    // Let a first-use download finish without opening the microphone afterwards.
    if (!this.ready) return this.restore();
    const id = this.activeId;
    if (!id) return;
    this.activeId = 0;
    this.flushing.set(id, { receivedFinal: false, audioTimer: setTimeout(() => this.flushedAudio(id), 600) });
    this.events.state({ state: 'flushing', id });
  }

  flushedAudio(id: number) {
    const entry = this.flushing.get(id);
    if (!entry?.audioTimer) return;
    clearTimeout(entry.audioTimer);
    entry.audioTimer = undefined;
    if (this.audioTargetId === id) this.audioTargetId = 0;
    entry.decodeTimer = setTimeout(() => {
      if (this.config.engine === 'cloud' && id === this.nextId && id > this.cancelledThrough) return this.fail('cloud');
      this.backend?.discard?.(id);
      this.finishFlush(id);
    }, decodeMs[this.config.engine]);
    if (id <= this.cancelledThrough && this.config.engine === 'cloud') queueMicrotask(() => this.finishFlush(id));
    else this.backend?.flush(id);
  }

  private finishFlush(id: number) {
    const entry = this.flushing.get(id);
    if (!entry) return;
    // Stop already cleared this preview. A second empty final could erase a newer one.
    if (id <= this.cancelledThrough) entry.receivedFinal = true;
    clearTimeout(entry.audioTimer);
    clearTimeout(entry.decodeTimer);
    this.flushing.delete(id);
    if (!entry.receivedFinal && !this.activeId) this.events.words('', true, 'ptt');
    if (!this.activeId && !this.flushing.size) this.restore();
  }

  private restore() {
    if (!this.returnToOpen) return this.idle();
    this.returnToOpen = false;
    this.activate('open');
  }

  private activate(mode: VoiceMode) {
    clearTimeout(this.rest);
    this.mode = mode;
    if (this.ready) {
      const id = ++this.nextId;
      this.activeId = this.audioTargetId = id;
      if (mode !== 'ptt' || id > this.cancelledThrough) {
        this.backend?.setMode(mode, id, this.config.engine === 'light' ? undefined : this.hotwords?.());
      }
      if (this.activeId === id) this.events.state({ state: 'on', mode, id });
    } else {
      this.events.state({ state: 'starting', mode });
      if (!this.backend) this.load();
    }
  }

  private load() {
    let shown = -1;
    const events: SpeechEvents = {
      progress: share => {
        const percent = Math.floor(share * 100);
        if (this.backend === backend && percent !== shown && this.mode !== 'off') {
          shown = percent;
          this.events.state({ state: 'downloading', mode: this.mode, share: percent / 100 });
        }
      },
      ready: () => {
        if (this.backend !== backend) return;
        this.ready = true;
        if (this.mode === 'off') this.idle();
        else this.activate(this.mode);
      },
      failed: reason => { if (this.backend === backend) this.fail(reason); },
      flushed: id => { if (this.backend === backend) this.finishFlush(id); },
      words: (text, final, mode, id) => {
        if (this.backend !== backend) return;
        if (mode === 'ptt') {
          if (id <= this.cancelledThrough) return;
          const entry = this.flushing.get(id);
          if (final) {
            if (!entry || entry.receivedFinal) return;
            entry.receivedFinal = true;
          } else if (id !== this.activeId && (!entry || id !== this.nextId)) return;
        } else if (id !== this.activeId) return;
        this.events.words(text, final, mode);
      },
    };
    const backend = this.backend = this.config.engine === 'cloud'
      ? new CloudSpeechBackend(this.config.connect, this.traditional, events)
      : new LocalSpeechBackend(this.config.engine, this.traditional, events);
    backend.start();
  }

  hear(samples: Float32Array, id: number) {
    if (this.ready && id && id === this.audioTargetId) this.backend?.hear(samples, id);
  }

  fail(reason: Extract<Microphone, { state: 'failed' }>['reason']) {
    const active = this.listening;
    this.close();
    if (active) this.events.state({ state: 'failed', reason });
  }

  private idle() {
    this.activeId = this.audioTargetId = 0;
    this.mode = 'off';
    this.events.state({ state: 'off' });
    clearTimeout(this.rest);
    // Keep the decoder warm for the next press, but never cancel a pending download.
    if (this.ready) this.rest = setTimeout(() => this.close(), 60000);
  }

  close() {
    this.interruptOpen();
    if (this.mode === 'ptt' && this.nextId > this.cancelledThrough) this.events.words('', true, 'ptt');
    clearTimeout(this.rest);
    for (const entry of this.flushing.values()) {
      clearTimeout(entry.audioTimer);
      clearTimeout(entry.decodeTimer);
    }
    this.flushing.clear();
    this.activeId = this.audioTargetId = 0;
    this.mode = 'off';
    this.ready = this.returnToOpen = false;
    const backend = this.backend;
    this.backend = undefined;
    backend?.close();
  }
}
