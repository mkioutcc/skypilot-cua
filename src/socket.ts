import { once } from 'node:events';
import WebSocket from 'ws';
import { endpointCapabilities, useWebSocket, type RelayConfig } from './model.js';

/** One conversation per connection. Keep store=false and the same bounded
 * context as HTTP: don't retain old screenshots through previous_response_id. */
export class ResponsesSocket {
  private socket?: WebSocket;
  private readonly streams = new WeakSet<Response>();

  owns(response: Response) { return this.streams.has(response); }
  private inFlight = false;
  private connecting?: Promise<WebSocket | undefined>;

  constructor(private config: RelayConfig) {}

  preconnect(signal: AbortSignal) {
    if (signal.aborted || !useWebSocket(this.config)) return;
    if (this.socket?.readyState === WebSocket.OPEN && !this.inFlight) return this.socket;
    // A failed eager probe is still the first request's attempt, even in forced mode.
    this.connecting ??= this.connect(signal);
    return this.connecting;
  }

  private async connect(signal: AbortSignal) {
    this.close();
    const caps = endpointCapabilities(this.config.url);
    const target = new URL(this.config.url);
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      const socket = new WebSocket(target, {
        headers: { Authorization: 'Bearer ' + this.config.apiKey }, followRedirects: false,
        perMessageDeflate: false, handshakeTimeout: 1500, maxPayload: 4 << 20,
      });
      this.socket = socket;
      socket.on('error', () => socket.terminate());
      await once(socket, 'open', { signal });
      caps.websocket = 'supported';
      return socket;
    } catch {
      // Cancellation or a local-only task ending during preconnect says nothing about the relay.
      if (this.socket && !signal.aborted) caps.websocket = 'unsupported';
      this.socket?.terminate();
      this.socket = undefined;
    }
  }

  /** Fall back to HTTP only before sending. An interrupted reply must obey the
   * normal stream retry rules instead of silently resubmitting after a click. */
  async request(body: object, signal: AbortSignal) {
    // A session's eager handshake outlives individual turns. Let a correction
    // stop waiting without consuming the probe or cancelling the next turn's socket.
    if (this.connecting && this.socket?.readyState === WebSocket.CONNECTING) {
      try { await once(this.socket, 'open', { signal }); }
      catch { signal.throwIfAborted(); } // connect() owns upgrade errors and HTTP fallback.
    }
    const connection = await this.preconnect(signal);
    this.connecting = undefined;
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
    this.connecting = undefined;
    this.inFlight = false;
  }
}
