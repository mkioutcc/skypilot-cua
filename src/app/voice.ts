import { utilityProcess, type UtilityProcess } from 'electron';
import { fileURLToPath } from 'node:url';
import type { FromListener, ToListener } from './listen.js';
import type { Microphone } from './messages.js';
import { fetchSpeech, speechFolder, speechReady } from './speech-model.js';

type Events = { state: (mic: Microphone) => void; words: (text: string, final: boolean) => void };

/** Turns microphone sound into words on this computer. */
export class Voice {
  private process?: UtilityProcess;
  private attempt = new AbortController();
  private rest?: NodeJS.Timeout;
  private on = false;

  constructor(private readonly traditional: boolean, private readonly events: Events) {}

  get listening() {
    return this.on;
  }

  private post(message: ToListener) {
    this.process?.postMessage(message);
  }

  async start() {
    if (this.on) return;
    this.on = true;
    clearTimeout(this.rest);
    this.attempt.abort();
    this.attempt = new AbortController();
    const { signal } = this.attempt;
    this.events.state({ state: 'starting' });
    try {
      if (!await speechReady()) {
        let shown = -1;
        await fetchSpeech(share => {
          const percent = Math.floor(share * 100);
          if (percent !== shown && !signal.aborted) this.events.state({ state: 'downloading', share: (shown = percent) / 100 });
        }, signal);
      }
    } catch {
      if (!signal.aborted) this.fail('download');
      return;
    }
    if (signal.aborted) return;
    if (this.process) {
      this.post({ type: 'reset' });
      return this.events.state({ state: 'on' });
    }
    const child = utilityProcess.fork(fileURLToPath(new URL('listen.js', import.meta.url)), [], { serviceName: 'SkyPilot speech' });
    this.process = child;
    child.on('exit', () => {
      if (this.process !== child) return;
      this.process = undefined;
      if (this.on) this.fail('engine');
    });
    child.on('message', (message: FromListener) => {
      if (this.process !== child) return;
      if (message.type === 'failed') return this.fail('engine');
      if (!this.on) return;
      if (message.type === 'ready') this.events.state({ state: 'on' });
      else this.events.words(message.text, message.final);
    });
    this.post({ type: 'load', folder: speechFolder, traditional: this.traditional });
  }

  hear(samples: Float32Array) {
    if (this.on) this.post({ type: 'audio', samples });
  }

  fail(reason: Extract<Microphone, { state: 'failed' }>['reason']) {
    this.stop();
    this.events.state({ state: 'failed', reason });
  }

  stop() {
    if (!this.on) return;
    this.on = false;
    this.attempt.abort();
    this.events.state({ state: 'off' });
    clearTimeout(this.rest);
    // Recognition needs a few hundred megabytes, so it does not stay loaded for long.
    this.rest = setTimeout(() => this.close(), 60000);
  }

  close() {
    const child = this.process;
    this.process = undefined;
    child?.kill();
  }
}
