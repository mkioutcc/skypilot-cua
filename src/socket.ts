import { once } from 'node:events';
import WebSocket from 'ws';
import type { ModelConfig } from './config.js';

/** Opt-in, one conversation per connection. Keep store=false and the same bounded
 * context as HTTP: don't retain old screenshots through previous_response_id. */
export class ResponsesSocket {
  private socket?: WebSocket;
  private unavailable = false;
  private readonly streams = new WeakSet<Response>();

  owns(response: Response) { return this.streams.has(response); }
  private inFlight = false;
  private connecting?: Promise<WebSocket | undefined>;

  constructor(private config: ModelConfig) {}

  preconnect(signal: AbortSignal) {
    if (this.unavailable || signal.aborted) return;
    if (this.socket?.readyState === WebSocket.OPEN && !this.inFlight) return this.socket;
    this.connecting ??= this.connect(signal).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect(signal: AbortSignal) {
    this.close();
    const target = new URL(this.config.url);
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      const socket = new WebSocket(target, {
        headers: { Authorization: 'Bearer ' + this.config.apiKey }, followRedirects: false,
        perMessageDeflate: false, handshakeTimeout: 2500, maxPayload: 4 << 20,
      });
      this.socket = socket;
      socket.on('error', () => socket.terminate());
      await once(socket, 'open', { signal });
      return socket;
    } catch {
      if (!signal.aborted) this.unavailable = true;
      this.close();
    }
  }

  /** Fall back to HTTP only before sending. An interrupted reply must obey the
   * normal stream retry rules instead of silently resubmitting after a click. */
  async request(body: object, signal: AbortSignal) {
    const connection = await this.preconnect(signal);
    signal.throwIfAborted();
    if (!connection || connection.readyState !== WebSocket.OPEN) return;
    this.inFlight = true;
    const encode = new TextEncoder();
    const terminate = () => connection.terminate();
    const events = new ReadableStream<Uint8Array>({
      start: controller => {
        let size = 0;
        const complete = (error?: Error) => {
          signal.removeEventListener('abort', terminate);
          connection.off('message', message);
          connection.off('close', closed);
          if (this.socket === connection) this.inFlight = false;
          if (error) { controller.error(error); terminate(); }
          else controller.close();
        };
        const closed = () => complete(new Error('Response stream closed.'));
        const message = (data: WebSocket.RawData) => {
          try {
            const raw = data.toString();
            size += raw.length;
            if (size > 8 << 20) return closed();
            const item = JSON.parse(raw);
            controller.enqueue(encode.encode('data: ' + JSON.stringify(item) + '\n\n'));
            if (['response.completed','response.incomplete','response.failed','error'].includes(item.type)) complete();
          } catch { closed(); }
        };
        signal.addEventListener('abort', terminate, { once: true });
        connection.on('message', message);
        connection.once('close', closed);
        connection.send(JSON.stringify({ type: 'response.create', ...body }), err => { if (err) terminate(); });
      },
      cancel: terminate,
    });
    const response = new Response(events, { headers: { 'Content-Type': 'text/event-stream' } });
    this.streams.add(response);
    return response;
  }

  close() {
    this.socket?.terminate();
    this.socket = undefined;
    this.inFlight = false;
  }
}
