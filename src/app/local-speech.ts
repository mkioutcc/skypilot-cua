import { utilityProcess, type UtilityProcess } from 'electron';
import { fileURLToPath } from 'node:url';
import type { LocalSpeechEngine } from '../preferences.js';
import type { FromListener, ToListener } from './listen.js';
import type { VoiceMode } from './messages.js';
import { fetchSpeech, speechPaths, speechReady } from './speech-model.js';
import type { SpeechBackend, SpeechEvents } from './speech.js';

export class LocalSpeechBackend implements SpeechBackend {
  private child?: UtilityProcess;
  private readonly loading = new AbortController();

  constructor(private readonly engine: LocalSpeechEngine, private readonly traditional: boolean, private readonly events: SpeechEvents) {}

  async start() {
    const { signal } = this.loading;
    try {
      if (!await speechReady(this.engine)) await fetchSpeech(this.engine, this.events.progress, signal);
    } catch {
      if (!signal.aborted) this.events.failed('download');
      return;
    }
    if (signal.aborted) return;
    try {
      const child = this.child = utilityProcess.fork(fileURLToPath(new URL('listen.js', import.meta.url)), [], { serviceName: 'SkyPilot speech' });
      child.on('exit', () => { if (!signal.aborted) this.events.failed('engine'); });
      child.on('message', (message: FromListener) => {
        if (signal.aborted) return;
        switch (message.type) {
          case 'failed': return this.events.failed('engine');
          case 'ready': return this.events.ready();
          case 'flushed': return this.events.flushed(message.id);
          case 'words': return this.events.words(message.text, message.final, message.mode, message.id);
        }
      });
      const { folder, vadPath } = speechPaths(this.engine);
      this.post({ type: 'load', engine: this.engine, folder, vadPath, traditional: this.traditional });
    } catch {
      this.events.failed('engine');
    }
  }

  private post(message: ToListener) { this.child?.postMessage(message); }
  setMode(mode: VoiceMode, id: number, hotwords?: string[]) { this.post({ type: 'mode', mode, id, ...(hotwords?.length && { hotwords }) }); }
  hear(samples: Float32Array, id: number) { this.post({ type: 'audio', samples, id }); }
  flush(id: number) { this.post({ type: 'flush', id }); }

  close() {
    this.loading.abort();
    this.child?.kill();
  }
}
