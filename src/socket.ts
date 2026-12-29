import { once } from 'node:events';
import WebSocket from 'ws';
import { endpointCapabilities, incompleteReason, setSteerCapability, steerCapability, useWebSocket, type RelayConfig } from './model.js';

export type SteerResult = 'accepted' | 'unsupported' | 'failed' | 'unavailable';

type PendingSteer = { input: string; resolver: PromiseWithResolvers<SteerResult> };
type TurnPhase =
  | { kind: 'starting'; pending?: PendingSteer }
  | { kind: 'active'; responseId: string }
  | { kind: 'steering'; responseId: string; buffered: string[]; resolver: PromiseWithResolvers<SteerResult> }
  | { kind: 'switching'; prevId: string };
type Turn = { model: string; phase: TurnPhase; enqueue: (line: string) => void; steered?: boolean; draining?: NodeJS.Timeout };

const unsupportedSteer = /steering_not_supported|steer.*not.*support|unsupported.*steer|unknown.*(?:event|type)|invalid.*type/i;
const rejectedSteer = /response\.steer|response_not_active|already completed/i;

/** One conversation per connection. Keep store=false and the same bounded
 * context as HTTP: don't retain old screenshots through previous_response_id. */
export class ResponsesSocket {
  private socket?: WebSocket;
  private readonly streams = new WeakMap<Response, Turn>();
  private activeTurn?: Turn;
  private connecting?: Promise<WebSocket | undefined>;
  private completed = false;

  constructor(private config: RelayConfig) {}

  owns(response: Response) { return this.streams.has(response); }
  wasSteered(response: Response) { return this.streams.get(response)?.steered; }
  get awaitingHandshake(): boolean { return this.socket?.readyState === WebSocket.CONNECTING; }
  get currentModel() { return this.activeTurn?.model ?? this.config.model; }

  readyFor(config: RelayConfig, parking = false) {
    const finished = this.completed && !this.activeTurn;
    return (finished || (parking && !!this.activeTurn?.draining)) && this.socket?.readyState === WebSocket.OPEN &&
      config.url === this.config.url && config.apiKey === this.config.apiKey &&
      config.model === this.config.model && config.transport === this.config.transport && useWebSocket(config);
  }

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
    turn.phase = { kind: 'steering', responseId, resolver, buffered: [] };
    socket.send(JSON.stringify({ type: 'response.steer', previous_response_id: responseId, input }), error => {
      if (error && this.activeTurn === turn && turn.phase.kind === 'steering' && turn.phase.resolver === resolver) {
        turn.phase.buffered.forEach(turn.enqueue);
        turn.phase = { kind: 'active', responseId };
        resolver.resolve('failed');
      }
    });
  }

  private endTurn(turn: Turn) {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    clearTimeout(turn.draining);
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
    let turn!: Turn;
    const encode = new TextEncoder();
    const terminate = () => {
      this.endTurn(turn);
      connection.terminate();
    };
    const events = new ReadableStream<Uint8Array>({
      start: controller => {
        this.completed = false;
        turn = { model: body.model ?? this.config.model, phase: { kind: 'starting' }, enqueue: line => controller.enqueue(encode.encode(line)) };
        this.activeTurn = turn;
        let size = 0;
        const complete = (error?: Error) => {
          signal.removeEventListener('abort', terminate);
          connection.off('message', message);
          connection.off('close', closed);
          this.endTurn(turn);
          if (error) connection.terminate();
          if (turn.draining) return;
          if (error) controller.error(error);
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
            const steered = item.type === 'response.incomplete' && incompleteReason(item) === 'steered';
            const terminal = !steered && ['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(item.type);
            if (terminal && this.activeTurn === turn) this.completed = item.type === 'response.completed';
            if (turn.draining) {
              if (terminal) complete();
              return;
            }
            const line = 'data: ' + JSON.stringify(item) + '\n\n';
            if (phase.kind === 'steering') {
              const { responseId, resolver, buffered } = phase;
              if (item.type === 'response.steer.accepted') {
                setSteerCapability(this.config.url, turn.model, 'supported');
                turn.steered = true;
                turn.phase = { kind: 'switching', prevId: responseId };
                resolver.resolve('accepted');
                return;
              }
              if (!terminal && item.type !== 'response.steer.failed') {
                buffered.push(line);
                return;
              }
              buffered.forEach(turn.enqueue);
              if (item.type === 'response.steer.failed' || item.type === 'error') {
                const details = [item.error?.code, item.code, item.error?.message, item.message].filter(value => typeof value === 'string');
                const unsupported = details.some(value => unsupportedSteer.test(value));
                if (unsupported || item.type === 'response.steer.failed' || details.some(value => rejectedSteer.test(value))) {
                  if (unsupported) setSteerCapability(this.config.url, turn.model, 'unsupported');
                  turn.phase = { kind: 'active', responseId };
                  resolver.resolve(unsupported ? 'unsupported' : 'failed');
                  return;
                }
              }
            }
            turn.enqueue(line);
            if (terminal) complete();
          } catch { closed(); }
        };
        signal.addEventListener('abort', terminate, { once: true });
        connection.on('message', message);
        connection.once('close', closed);
        connection.send(JSON.stringify({ type: 'response.create', ...body }), err => { if (err) terminate(); });
      },
      cancel: () => {
        if (this.activeTurn !== turn) return;
        if (signal.aborted || turn.phase.kind === 'steering' ||
            (turn.phase.kind === 'starting' && turn.phase.pending)) return terminate();
        // A complete JSON line often precedes response.completed by one packet.
        // Discard the tail while the app observes the result. Never wait for
        // it to start new work or reuse this connection before the terminal.
        turn.draining = setTimeout(terminate, 450).unref();
      },
    });
    const response = new Response(events, { headers: { 'Content-Type': 'text/event-stream' } });
    this.streams.set(response, turn);
    return response;
  }

  close() {
    this.completed = false;
    this.socket?.terminate();
    this.socket = undefined;
    this.connecting = undefined;
    if (this.activeTurn) this.endTurn(this.activeTurn);
  }
}
