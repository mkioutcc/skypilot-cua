import { once } from 'node:events';
import WebSocket from 'ws';
import { endpointCapabilities, incompleteReason, setSteerCapability, steerCapability, useWebSocket, type RelayConfig } from './model.js';

export type SteerResult = 'accepted' | 'unsupported' | 'failed' | 'unavailable';

type PendingSteer = { input: string; resolver: PromiseWithResolvers<SteerResult> };
type TurnPhase =
  | { kind: 'starting'; pending?: PendingSteer }
  | { kind: 'active'; responseId: string }
  | { kind: 'steering'; responseId: string; resolver: PromiseWithResolvers<SteerResult> }
  | { kind: 'switching'; prevId: string };
type Turn = { model: string; phase: TurnPhase };

const unsupportedSteer = /steering_not_supported|steer.*not.*support|unsupported.*steer|unknown.*(?:event|type)|invalid.*type|response\.steer/i;

/** One conversation per connection. Keep store=false and the same bounded
 * context as HTTP: don't retain old screenshots through previous_response_id. */
export class ResponsesSocket {
  private socket?: WebSocket;
  private readonly streams = new WeakSet<Response>();
  private activeTurn?: Turn;
  private connecting?: Promise<WebSocket | undefined>;

  constructor(private config: RelayConfig) {}

  owns(response: Response) { return this.streams.has(response); }
  get awaitingHandshake(): boolean { return this.socket?.readyState === WebSocket.CONNECTING; }
  get currentModel() { return this.activeTurn?.model ?? this.config.model; }

  async steer(input: string): Promise<SteerResult> {
    const turn = this.activeTurn;
    if (steerCapability(this.config.url, this.currentModel) === 'unsupported') return 'unsupported';
    if (!turn || this.socket?.readyState !== WebSocket.OPEN) return 'unavailable';
    const { phase } = turn;
    if (phase.kind === 'steering' || phase.kind === 'switching' || (phase.kind === 'starting' && phase.pending)) return 'unavailable';
    const pending = { input, resolver: Promise.withResolvers<SteerResult>() };
    if (phase.kind === 'starting') phase.pending = pending;
    else this.sendSteer(this.socket, turn, phase.responseId, pending);
    return pending.resolver.promise;
  }

  private sendSteer(socket: WebSocket, turn: Turn, responseId: string, { input, resolver }: PendingSteer) {
    turn.phase = { kind: 'steering', responseId, resolver };
    socket.send(JSON.stringify({ type: 'response.steer', previous_response_id: responseId, input }), error => {
      if (error && turn.phase.kind === 'steering' && turn.phase.resolver === resolver) {
        turn.phase = { kind: 'active', responseId };
        resolver.resolve('failed');
      }
    });
  }

  private endTurn(turn: Turn) {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    const { phase } = turn;
    if (phase.kind === 'starting') phase.pending?.resolver.resolve('failed');
    if (phase.kind === 'steering') phase.resolver.resolve('failed');
  }

  preconnect(signal: AbortSignal) {
    if (signal.aborted || !useWebSocket(this.config)) return;
    if (this.socket?.readyState === WebSocket.OPEN && !this.activeTurn) return this.socket;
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
  async request(body: { model?: string }, signal: AbortSignal) {
    // A session's eager handshake outlives individual turns. Let a correction
    // stop waiting without consuming the probe or cancelling the next turn's socket.
    if (this.connecting && this.socket && this.awaitingHandshake) {
      try { await once(this.socket, 'open', { signal }); }
      catch { signal.throwIfAborted(); } // connect() owns upgrade errors and HTTP fallback.
    }
    const connection = await this.preconnect(signal);
    this.connecting = undefined;
    signal.throwIfAborted();
    if (!connection || connection.readyState !== WebSocket.OPEN) return;
    const turn: Turn = { model: body.model ?? this.config.model, phase: { kind: 'starting' } };
    this.activeTurn = turn;
    const encode = new TextEncoder();
    const terminate = () => {
      this.endTurn(turn);
      connection.terminate();
    };
    const events = new ReadableStream<Uint8Array>({
      start: controller => {
        let size = 0;
        const complete = (error?: Error) => {
          signal.removeEventListener('abort', terminate);
          connection.off('message', message);
          connection.off('close', closed);
          this.endTurn(turn);
          if (error) { controller.error(error); connection.terminate(); }
          else controller.close();
        };
        const closed = () => complete(new Error('Response stream closed.'));
        const message = (data: WebSocket.RawData) => {
          try {
            const raw = data.toString();
            size += raw.length;
            if (size > 8 << 20) return closed();
            const item = JSON.parse(raw);
            const { phase } = turn;
            if (item.type === 'response.created') {
              const id = item.response?.id;
              if (typeof id !== 'string' || !id) return;
              if (phase.kind === 'starting' && phase.pending) this.sendSteer(connection, turn, id, phase.pending);
              else if (phase.kind === 'starting' || (phase.kind === 'switching' && id !== phase.prevId)) {
                turn.phase = { kind: 'active', responseId: id };
              }
              return;
            }
            if (phase.kind === 'steering') {
              const { responseId, resolver } = phase;
              if (item.type === 'response.steer.accepted') {
                setSteerCapability(this.config.url, turn.model, 'supported');
                turn.phase = { kind: 'switching', prevId: responseId };
                resolver.resolve('accepted');
                return;
              }
              if (item.type === 'response.steer.failed' || item.type === 'error') {
                const unsupported = [item.error?.code, item.code, item.error?.message, item.message]
                  .some(value => typeof value === 'string' && unsupportedSteer.test(value));
                if (unsupported || item.type === 'response.steer.failed') {
                  if (unsupported) setSteerCapability(this.config.url, turn.model, 'unsupported');
                  turn.phase = { kind: 'active', responseId };
                  resolver.resolve(unsupported ? 'unsupported' : 'failed');
                  return;
                }
              }
            }
            controller.enqueue(encode.encode('data: ' + JSON.stringify(item) + '\n\n'));
            if (item.type === 'response.incomplete' && incompleteReason(item) === 'steered') return;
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
    if (this.activeTurn) this.endTurn(this.activeTurn);
  }
}
