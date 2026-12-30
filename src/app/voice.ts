import { utilityProcess, type UtilityProcess } from 'electron';
import { fileURLToPath } from 'node:url';
import type { FromListener, ToListener } from './listen.js';
import type { Microphone, VoiceMode } from './messages.js';
import { fetchSpeech, speechPaths, speechReady } from './speech-model.js';

type Events = { state: (mic: Microphone) => void; words: (text: string, final: boolean, mode: VoiceMode) => void };

/** Turns microphone sound into words on this computer. */
export class Voice {
  private process?: UtilityProcess;
  private loading?: AbortController;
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

  cancelPtt() {
    if (this.mode !== 'ptt') return false;
    // A pending press may not have an id yet. Keep cancelling until a new press starts.
    this.cancelledThrough = Infinity;
    return true;
  }

  start() {
    if (this.mode === 'ptt') this.returnToOpen = true;
    else if (this.mode === 'off') this.activate('open');
  }

  // An empty final cancels only an unfinished open-mic request, including its start timer.
  private interruptOpen() {
    if (this.mode === 'open' && this.activeId) this.events.words('', true, 'open');
  }

  stop() {
    this.returnToOpen = false;
    if (this.mode !== 'open') return;
    this.interruptOpen();
    this.loading?.abort();
    this.loading = undefined;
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
    this.post({ type: 'flush', id });
    entry.decodeTimer = setTimeout(() => this.finishFlush(id), 1500);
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
      this.post({ type: 'mode', mode, id });
      this.events.state({ state: 'on', mode, id });
    } else {
      this.events.state({ state: 'starting', mode });
      if (!this.loading && !this.process) void this.load();
    }
  }

  private async load() {
    this.loading = new AbortController();
    const { signal } = this.loading;
    try {
      if (!await speechReady('light') && !signal.aborted) {
        let shown = -1;
        await fetchSpeech('light', share => {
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
        if (this.mode === 'off') this.idle();
        else this.activate(this.mode);
      } else if (message.type === 'flushed') this.finishFlush(message.id);
      else {
        if (message.mode === 'ptt' && message.final) {
          const entry = this.flushing.get(message.id);
          if (!entry || entry.receivedFinal) return;
          entry.receivedFinal = true;
        } else if (message.id !== this.activeId) return;
        if (message.mode === 'ptt' && message.id <= this.cancelledThrough) return;
        this.events.words(message.text, message.final, message.mode);
      }
    });
    const { folder, vadPath } = speechPaths('light');
    this.post({ type: 'load', engine: 'light', folder, vadPath, traditional: this.traditional });
  }

  hear(samples: Float32Array, id: number) {
    if (this.ready && id && id === this.audioTargetId) this.post({ type: 'audio', samples, id });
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
    if (this.process) this.rest = setTimeout(() => this.close(), 60000);
  }

  close() {
    this.interruptOpen();
    this.loading?.abort();
    this.loading = undefined;
    clearTimeout(this.rest);
    for (const entry of this.flushing.values()) {
      clearTimeout(entry.audioTimer);
      clearTimeout(entry.decodeTimer);
    }
    this.flushing.clear();
    this.activeId = this.audioTargetId = 0;
    this.mode = 'off';
    this.ready = this.returnToOpen = false;
    const child = this.process;
    this.process = undefined;
    child?.kill();
  }
}
