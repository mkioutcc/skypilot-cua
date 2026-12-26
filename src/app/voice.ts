import { utilityProcess, type UtilityProcess } from 'electron';
import { fileURLToPath } from 'node:url';
import type { FromListener, ToListener } from './listen.js';
import type { Microphone, VoiceMode } from './messages.js';
import { fetchSpeech, speechFolder, speechReady } from './speech-model.js';

// false reports an invalid recording. null belongs to a previous conversation.
type ColdCheck = () => boolean | null;

type Events = {
  state: (mic: Microphone) => void;
  words: (text: string, final: boolean, mode: VoiceMode) => void;
  discarded?: () => void;
  coldPress?: () => ColdCheck | undefined;
};

/** Turns microphone sound into words on this computer. */
export class Voice {
  private process?: UtilityProcess;
  private loading?: AbortController;
  private ready = false;
  private rest?: NodeJS.Timeout;
  private mode: 'off' | VoiceMode = 'off';
  private returnToOpen = false;
  private nextId = 0;
  private activeId = 0;
  private audioTargetId = 0;
  private held = false;
  private cold?: { id: number; current: ColdCheck; packets: Float32Array[] };
  private readonly flushing = new Map<number, {
    guard?: { current: ColdCheck; expires: number };
    audioTimer?: NodeJS.Timeout; decodeTimer?: NodeJS.Timeout; receivedFinal: boolean;
  }>();

  constructor(private readonly traditional: boolean, private readonly events: Events) {}

  get listening() {
    return this.mode !== 'off';
  }

  get open() {
    return this.mode === 'open' || this.returnToOpen;
  }

  private post(message: ToListener) {
    this.process?.postMessage(message);
  }

  start() {
    if (this.held || this.mode === 'ptt') this.returnToOpen = true;
    else if (this.mode === 'off') this.activate('open');
  }

  stop() {
    this.returnToOpen = false;
    if (this.mode !== 'open') return;
    this.loading?.abort();
    this.loading = undefined;
    this.idle();
  }

  startPtt() {
    if (this.held) return;
    if (this.cold && this.flushing.has(this.cold.id)) this.discardCold();
    if (this.mode === 'ptt' && (this.activeId || !this.ready)) return;
    if (this.mode === 'open') {
      this.returnToOpen = true;
      this.events.words('', true, 'open');
    }
    // Queue the previous decode before switching the listener to this press.
    if (this.flushing.has(this.audioTargetId)) this.flushedAudio(this.audioTargetId);
    if (!this.ready && !this.loading && this.mode === 'off') {
      const current = this.events.coldPress?.();
      if (current) this.cold = { id: ++this.nextId, current, packets: [] };
    }
    this.held = true;
    this.activate('ptt');
  }

  endPtt() {
    const discarded = this.held && this.mode === 'off';
    this.held = false;
    if (discarded) return this.restore();
    if (this.mode !== 'ptt') return;
    // Let a first-use download finish without opening the microphone afterwards.
    const id = this.activeId;
    if (!this.ready && !id && !this.flushing.size) {
      if (this.cold) return this.discardCold();
      return this.restore();
    }
    if (!id) return;
    if (this.cold && !this.cold.current()) return this.discardCold();
    this.activeId = 0;
    // A ready decoder can queue another press. Keep the first one's safety checks until its final.
    const guard = this.cold && { current: this.cold.current, expires: performance.now() + 1500 };
    if (this.ready) this.cold = undefined;
    this.flushing.set(id, { guard, receivedFinal: false, audioTimer: setTimeout(() => this.flushedAudio(id), 600) });
    this.events.state({ state: 'flushing', id });
  }

  flushedAudio(id: number) {
    const entry = this.flushing.get(id);
    if (!entry?.audioTimer) return;
    clearTimeout(entry.audioTimer);
    entry.audioTimer = undefined;
    if (this.audioTargetId === id) this.audioTargetId = 0;
    if (!this.ready && this.cold && !this.cold.packets.length) return this.discardCold();
    if (this.ready) this.post({ type: 'flush', id });
    entry.decodeTimer = setTimeout(() => this.finishFlush(id),
      entry.guard ? Math.max(0, entry.guard.expires - performance.now()) : 1500);
  }

  private reportDiscard(current: ColdCheck, idle = true) {
    if (current() === null) return;
    // A failed mic state would stop a newer recording.
    if (idle) this.events.state({ state: 'failed', reason: 'discarded' });
    else this.events.discarded?.();
  }

  private discardCold() {
    if (!this.cold) return;
    const { id, current } = this.cold;
    if (this.flushing.has(id)) return this.finishFlush(id);
    this.cold = undefined;
    this.reportDiscard(current);
    // A held key still owns the tail, even if open mic was requested in the meantime.
    if (this.held) return this.idle();
    this.restore();
  }

  private finishFlush(id: number) {
    const entry = this.flushing.get(id);
    if (!entry) return;
    clearTimeout(entry.audioTimer);
    clearTimeout(entry.decodeTimer);
    if (this.cold?.id === id) this.cold = undefined;
    this.flushing.delete(id);
    const idle = !this.activeId && !this.flushing.size;
    if (!entry.receivedFinal && entry.guard) this.reportDiscard(entry.guard.current, idle);
    else if (!entry.receivedFinal && !this.activeId) this.events.words('', true, 'ptt');
    if (idle) this.restore();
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
      this.post({ type: 'mode', mode, id });
      this.events.state({ state: 'on', mode, id });
    } else if (this.cold && this.process) {
      if (!this.cold.current()) return this.discardCold();
      this.activeId = this.audioTargetId = this.cold.id;
      this.events.state({ state: 'on', mode, id: this.cold.id });
    } else {
      this.events.state({ state: 'starting', mode });
      if (!this.loading && !this.process) void this.load();
    }
  }

  private async load() {
    this.loading = new AbortController();
    const { signal } = this.loading;
    try {
      if (!await speechReady() && !signal.aborted) {
        this.cold = undefined;
        let shown = -1;
        await fetchSpeech(share => {
          const percent = Math.floor(share * 100);
          if (percent !== shown && !signal.aborted && this.mode !== 'off') {
            this.events.state({ state: 'downloading', mode: this.mode, share: (shown = percent) / 100 });
          }
        }, signal);
      }
    } catch {
      if (!signal.aborted) this.fail('download');
      return;
    }
    if (signal.aborted) return;
    this.loading = undefined;
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(fileURLToPath(new URL('listen.js', import.meta.url)), [], { serviceName: 'SkyPilot speech' });
    } catch {
      return this.fail('engine');
    }
    this.process = child;
    child.on('exit', () => {
      if (this.process === child) this.fail('engine');
    });
    child.on('message', (message: FromListener) => {
      if (this.process !== child) return;
      if (message.type === 'failed') return this.fail('engine');
      if (message.type === 'ready') {
        this.ready = true;
        const cold = this.cold;
        if (cold) {
          const { id } = cold;
          const guard = this.flushing.get(id)?.guard;
          if (!cold.current() || (guard && performance.now() >= guard.expires)) return this.discardCold();
          this.post({ type: 'mode', mode: 'ptt', id });
          for (const samples of cold.packets) this.post({ type: 'audio', id, samples });
          cold.packets = [];
          if (guard && !this.audioTargetId) this.post({ type: 'flush', id });
        } else if (this.mode === 'off') this.idle();
        else this.activate(this.mode);
      } else if (message.type === 'flushed') {
        this.finishFlush(message.id);
      } else {
        if (!message.final && this.cold?.id === message.id && this.cold.current() === null) return;
        if (message.mode === 'ptt' && message.final) {
          const entry = this.flushing.get(message.id);
          if (!entry || entry.receivedFinal) return;
          const { guard } = entry;
          if (guard && (!guard.current() || performance.now() >= guard.expires)) return this.finishFlush(message.id);
          if (this.cold?.id === message.id) this.cold = undefined;
          entry.receivedFinal = true;
        } else if (message.id !== this.activeId) return;
        this.events.words(message.text, message.final, message.mode);
      }
    });
    this.post({ type: 'load', folder: speechFolder, traditional: this.traditional });
    if (this.cold) this.activate('ptt');
  }

  hear(samples: Float32Array, id: number) {
    if (!id || id !== this.audioTargetId) return;
    if (this.cold && !this.cold.current()) return this.discardCold();
    if (this.ready) this.post({ type: 'audio', samples, id });
    else if (this.cold?.id === id) {
      // Two seconds of 16 kHz mono PCM. Don't drop a leading word to make room.
      if (this.cold.packets.length >= 20 || samples.length > 1600) return this.discardCold();
      this.cold.packets.push(samples);
    }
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
    if (this.process && !this.held) this.rest = setTimeout(() => this.close(), 60000);
  }

  close() {
    this.loading?.abort();
    this.loading = undefined;
    clearTimeout(this.rest);
    for (const entry of this.flushing.values()) {
      clearTimeout(entry.audioTimer);
      clearTimeout(entry.decodeTimer);
    }
    this.flushing.clear();
    this.held = false;
    this.cold = undefined;
    this.activeId = this.audioTargetId = 0;
    this.mode = 'off';
    this.ready = this.returnToOpen = false;
    const child = this.process;
    this.process = undefined;
    child?.kill();
  }
}
