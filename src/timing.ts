/** A request can be retried, cancelled or yield several steps. Keep these separate
 * from turns (which can also be entirely local). No model text or images in traces. */
export type RequestEvent = 'request' | 'headers' | 'connected' | 'text' | 'cancelled';
type Sample = { request: number; turn: number; startMs: number; imageBytes: number; transport?: 'http' | 'websocket'; headersMs?: number; firstTextMs?: number;
  validStepMs?: number; firstInputMs?: number; cancelled?: boolean; effort?: string };

export class Timing {
  readonly samples: Sample[] = [];
  private last?: Sample;
  private sent = 0;
  private readonly totals = { requests: 0, imageBytes: 0, cancelledRequests: 0, firstTokenMs: null as number | null };

  constructor(private origin: number) {}

  record(turn: number, imageBytes: number, effort?: string) {
    return (event: RequestEvent) => {
      if (event === 'request') {
        this.sent = performance.now();
        this.totals.requests++;
        this.totals.imageBytes += imageBytes;
        this.last = { request: this.totals.requests, turn, startMs: Math.round(this.sent - this.origin), imageBytes };
        if (effort && /^(none|minimal|low|medium|high|xhigh)$/.test(effort)) this.last.effort = effort;
        this.samples.push(this.last);
        if (this.samples.length > 32) this.samples.shift();
      } else if (this.last) {
        const ms = Math.round(performance.now() - this.sent);
        if (event === 'headers') { this.last.headersMs = ms; this.last.transport = 'http'; }
        else if (event === 'connected') this.last.transport = 'websocket';
        else if (event === 'text') {
          this.last.firstTextMs = ms;
          this.totals.firstTokenMs ??= ms;
        } else {
          this.last.cancelled = true;
          this.totals.cancelledRequests++;
        }
      }
    };
  }

  mark(field: 'validStepMs' | 'firstInputMs') {
    if (this.last) this.last[field] ??= Math.round(performance.now() - this.sent);
  }

  status() { return { ...this.totals, samples: this.samples }; }
}
