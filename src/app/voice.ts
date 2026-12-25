import { utilityProcess, type UtilityProcess } from 'electron';
import { fileURLToPath } from 'node:url';
import type { FromListener, ToListener } from './listen.js';
import type { Microphone, VoiceMode } from './messages.js';
import { fetchSpeech, speechFolder, speechReady } from './speech-model.js';

type Events = { state: (mic: Microphone) => void; words: (text: string, final: boolean, mode: VoiceMode) => void };

/** Turns microphone sound into words on this computer. */
export class Voice {
  private process?: UtilityProcess;
  private loading?: AbortController;
  private ready = false;
  private rest?: NodeJS.Timeout;
  private mode: 'off' | VoiceMode = 'off';
  private returnToOpen = false;
  private pttHeld = false;
  private flushing = false;
  private audioTimeout?: NodeJS.Timeout;
  private decodeTimeout?: NodeJS.Timeout;
  private receivedFinal = false;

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
    if (this.mode === 'ptt') this.returnToOpen = true;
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
    this.pttHeld = true;
    // Finish the previous utterance first: its last audio may still be in the renderer.
    if (this.mode === 'ptt') return;
    if (this.mode === 'open') {
      this.returnToOpen = true;
      this.events.words('', true, 'open');
    }
    this.activate('ptt');
  }

  endPtt() {
    this.pttHeld = false;
    if (this.mode !== 'ptt' || this.flushing) return;
    // Let a first-use download finish without opening the microphone afterwards.
    if (!this.ready) return this.restore();
    this.flushing = true;
    this.receivedFinal = false;
    this.audioTimeout = setTimeout(() => this.flushedAudio(), 600);
    this.events.state({ state: 'flushing' });
  }

  flushedAudio() {
    if (!this.audioTimeout) return;
    clearTimeout(this.audioTimeout);
    this.audioTimeout = undefined;
    this.post({ type: 'flush' });
    this.decodeTimeout = setTimeout(() => this.finishFlush(), 1500);
  }

  private finishFlush() {
    if (!this.decodeTimeout) return;
    clearTimeout(this.decodeTimeout);
    this.decodeTimeout = undefined;
    this.flushing = false;
    if (!this.receivedFinal) this.events.words('', true, 'ptt');
    this.restore();
  }

  private restore() {
    if (this.pttHeld) return this.activate('ptt');
    if (!this.returnToOpen) return this.idle();
    this.returnToOpen = false;
    this.activate('open');
  }

  private activate(mode: VoiceMode) {
    clearTimeout(this.rest);
    this.mode = mode;
    if (this.ready) {
      this.post({ type: 'mode', mode });
      this.events.state({ state: 'on', mode });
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
        if (this.mode === 'off') this.idle();
        else this.activate(this.mode);
      } else if (message.type === 'flushed') this.finishFlush();
      else if (message.mode === this.mode) {
        if (message.mode === 'ptt' && message.final) {
          if (!this.flushing) return;
          this.receivedFinal = true;
        }
        this.events.words(message.text, message.final, message.mode);
      }
    });
    this.post({ type: 'load', folder: speechFolder, traditional: this.traditional });
  }

  hear(samples: Float32Array) {
    if (this.ready && this.listening && !this.decodeTimeout) this.post({ type: 'audio', samples });
  }

  fail(reason: Extract<Microphone, { state: 'failed' }>['reason']) {
    const active = this.listening;
    this.close();
    if (active) this.events.state({ state: 'failed', reason });
  }

  private idle() {
    this.mode = 'off';
    this.events.state({ state: 'off' });
    clearTimeout(this.rest);
    // Keep the decoder warm for the next press, but never cancel a pending download.
    if (this.process) this.rest = setTimeout(() => this.close(), 60000);
  }

  close() {
    this.loading?.abort();
    this.loading = undefined;
    clearTimeout(this.rest);
    clearTimeout(this.audioTimeout);
    clearTimeout(this.decodeTimeout);
    this.audioTimeout = this.decodeTimeout = undefined;
    this.mode = 'off';
    this.ready = this.pttHeld = this.returnToOpen = this.flushing = false;
    const child = this.process;
    this.process = undefined;
    child?.kill();
  }
}
