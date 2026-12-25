import { setTimeout as delay } from 'node:timers/promises';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { z } from 'zod';
import type { ResponsesSocket } from './socket.js';
import type { RequestEvent } from './timing.js';
import type { ModelConfig } from './config.js';
import type { Preferences } from './preferences.js';
import { AgentError, groupKeys, StepError } from './contract.js';

export type Message = { role: 'user' | 'assistant'; text: string };
export type Request = { instructions: string; talk: Message[]; image?: { data: string; mimeType: string }; cacheKey?: string; singleAttempt?: boolean };
export type RelayConfig = ModelConfig & { transport?: Preferences['transport']; fastModel?: string };

/** A retry needs a fresh ledger snapshot, not the request from before the correction. */
export class SteeredInterruptedError extends Error {}

export class RelayError extends AgentError {
  constructor(readonly status: number, reason: string) { super(reason); }
}

type CapabilityState = 'unknown' | 'supported' | 'unsupported';
type EndpointCapabilities = { promptCacheKey: CapabilityState; websocket: CapabilityState; steer: Map<string, CapabilityState> };
const endpoints = new Map<string, EndpointCapabilities>();

export function resetEndpointCapabilities() { endpoints.clear(); }

export function endpointCapabilities(url: string): EndpointCapabilities {
  const { origin, pathname } = new URL(url);
  const key = origin + pathname;
  let caps = endpoints.get(key);
  if (!caps) {
    caps = { promptCacheKey: 'unknown', websocket: 'unknown', steer: new Map() };
    endpoints.set(key, caps);
  }
  return caps;
}

export function steerCapability(url: string, model: string): CapabilityState {
  return endpointCapabilities(url).steer.get(model) ?? 'unknown';
}

export function setSteerCapability(url: string, model: string, state: CapabilityState): void {
  endpointCapabilities(url).steer.set(model, state);
}

export function useWebSocket(config: RelayConfig) {
  const override = process.env.SKYPILOT_TRANSPORT;
  const mode = override === 'http' || override === 'websocket' ? override : config.transport;
  return mode === 'websocket' || (mode !== 'http' && endpointCapabilities(config.url).websocket !== 'unsupported');
}

export async function modelSocket(config: RelayConfig) {
  if (!useWebSocket(config)) return;
  const { ResponsesSocket } = await import('./socket.js');
  return new ResponsesSocket(config);
}

/** A failure that a new request may fix. */
class Transient extends Error {
  constructor(message: string, readonly after = 0) {
    super(message);
  }
}

/** Splits streamed text into top-level JSON objects, whatever surrounds them. */
export class ObjectScanner {
  private text = '';
  private depth = 0;
  private start = 0;
  private at = 0;
  private quoted = false;

  push(chunk: string) {
    this.text += chunk;
    const found: unknown[] = [];
    for (; this.at < this.text.length; this.at++) {
      const char = this.text[this.at];
      if (this.quoted) {
        if (char === '\\') {
          if (this.at + 1 >= this.text.length) break;
          this.at++;
        } else if (char === '"') this.quoted = false;
      } else if (char === '"') this.quoted = this.depth > 0;
      else if (char === '{') {
        if (this.depth++ === 0) this.start = this.at;
      } else if (char === '}' && this.depth > 0 && --this.depth === 0) {
        const source = this.text.slice(this.start, this.at + 1);
        try {
          found.push(JSON.parse(source));
        } catch {
          throw new StepError(`Not valid JSON: ${source.slice(0, 120)}`);
        }
      }
    }
    if (this.depth === 0) {
      this.text = '';
      this.at = 0;
    }
    return found;
  }

  get unfinished() {
    return this.depth > 0;
  }
}

const wrapper = z.union([z.object({ steps: z.array(z.unknown()) }), z.object({ actions: z.array(z.unknown()) })]);
const unwrap = (value: unknown) => {
  const inner = wrapper.safeParse(value).data;
  return !inner ? [value] : 'steps' in inner ? inner.steps : inner.actions;
};

const event = z.object({ type: z.string(), delta: z.unknown().optional(), response: z.unknown().optional(),
  incomplete_details: z.unknown().optional(), error: z.unknown().optional() });
const incomplete = z.object({ incomplete_details: z.object({ reason: z.string().nullish() }).nullish() });
const incompleteEvent = incomplete.extend({ response: incomplete.nullish() });

export function incompleteReason(value: unknown) {
  const item = incompleteEvent.parse(value);
  return item.response?.incomplete_details?.reason ?? item.incomplete_details?.reason;
}

const problem = z.object({ message: z.string() });
const output = z.object({
  output: z.array(z.object({ type: z.string(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() })),
});

function finalText(response: unknown) {
  const items = output.safeParse(response).data?.output ?? [];
  return items.filter(i => i.type === 'message').flatMap(i => i.content ?? []).map(c => c.text ?? '').join('\n');
}

function explain(body: string) {
  try {
    const parsed = z.object({ error: problem }).safeParse(JSON.parse(body));
    return parsed.data ? ` ${parsed.data.error.message.slice(0, 200)}` : '';
  } catch {
    return '';
  }
}

async function open(config: ModelConfig, request: Request, signal: AbortSignal, socket?: ResponsesSocket,
  onRequest?: () => void): Promise<Response> {
  const { talk, image } = request;
  const caps = endpointCapabilities(config.url);
  const cacheKey = caps.promptCacheKey === 'unsupported' ? undefined : request.cacheKey;
  const input = talk.map(({ role, text }, i) => ({
    role, content: [
      { type: role === 'user' ? 'input_text' : 'output_text', text },
      ...(i === talk.length - 1 && image ? [{ type: 'input_image', image_url: `data:${image.mimeType};base64,${image.data}` }] : []),
    ],
  }));
  const payload = {
    model: config.model, store: false, instructions: request.instructions, max_output_tokens: 6000, input,
    ...(config.effort ? { reasoning: { effort: config.effort } } : {}),
    ...(config.priority ? { service_tier: 'priority' } : {}),
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
  };
  let response: Response;
  try {
    const persistent = await socket?.request(payload, signal);
    // A cancelled upgrade wait hasn't sent a request. Count the actual create or HTTP fallback.
    signal.throwIfAborted();
    onRequest?.();
    if (persistent) return persistent;
    response = await fetch(config.url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ ...payload, stream: true }),
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new Transient(`Cannot reach the model service${error instanceof Error && error.cause instanceof Error && 'code' in error.cause ? ` (${String(error.cause.code)})` : ''}.`);
  }
  if (response.ok && response.body) {
    if (cacheKey) caps.promptCacheKey = 'supported';
    return response;
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    throw new AgentError(`Model service returned HTTP ${response.status}. Check the API key and model access.`);
  }
  const body = await response.text().catch(() => '');
  // Only retry a rejected request, never a partially consumed stream.
  if (cacheKey && (response.status === 400 || response.status === 422) &&
      /prompt_cache_key|(?:unknown|unrecogni[sz]ed|extra|unsupported)[\s_-]+(?:request[\s_-]+)?(?:param(?:eter)?s?|fields?|inputs?|forbidden)\b/i.test(body)) {
    caps.promptCacheKey = 'unsupported';
    return open(config, { ...request, cacheKey: undefined }, signal);
  }
  const reason = `Model service returned HTTP ${response.status}.${explain(body)}`;
  if ([408, 409, 425, 429].includes(response.status) || response.status >= 500) {
    throw new Transient(reason, Math.min(15, Number(response.headers.get('retry-after')) || 0) * 1000);
  }
  throw new RelayError(response.status, reason);
}

type TextEvent = { kind: 'delta'; text: string } | { kind: 'steered' };

async function* texts(response: Response): AsyncGenerator<TextEvent> {
  if (!response.body) return;
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    yield { kind: 'delta', text: finalText(await response.json()) };
    return;
  }
  const events = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 4 << 20 }));
  let streamed = false;
  for await (const { data } of events) {
    if (data === '[DONE]') break;
    const item = event.parse(JSON.parse(data));
    if (item.type === 'response.output_text.delta' && typeof item.delta === 'string') {
      streamed = true;
      yield { kind: 'delta', text: item.delta };
    } else if (item.type === 'response.completed') {
      if (!streamed) yield { kind: 'delta', text: finalText(item.response) };
      return;
    } else if (item.type === 'response.incomplete') {
      if (incompleteReason(item) !== 'steered') return;
      streamed = false;
      yield { kind: 'steered' };
    } else if (item.type === 'error' || item.type === 'response.failed') {
      const nested = z.object({ error: problem }).safeParse(item.response).data?.error ?? problem.safeParse(item.error).data;
      throw new Transient(`The model stopped with an error. ${nested?.message.slice(0, 200) ?? ''}`.trim());
    }
  }
  if (!streamed) throw new Transient('The model connection ended without an answer.');
}

/** Yields each JSON object as soon as the model has finished writing it. */
export async function* think(config: RelayConfig, request: Request, signal: AbortSignal,
  report?: (event: RequestEvent) => void, socket?: ResponsesSocket, batchCursor = false): AsyncGenerator<unknown> {
  signal.throwIfAborted();
  // A Session supplies a reusable connection. One-shot callers (e.g. Settings) own theirs.
  const connection = socket ?? await modelSocket(config);
  try {
    yield* streamSteps(config, request, signal, report, connection, batchCursor);
  } finally {
    if (!socket) connection?.close();
  }
}

async function* streamSteps(config: RelayConfig, request: Request, signal: AbortSignal,
  report: ((event: RequestEvent) => void) | undefined, socket: ResponsesSocket | undefined, batchCursor: boolean): AsyncGenerator<unknown> {
  for (let attempt = 1; ; attempt++) {
    let scanner = new ObjectScanner();
    const deadline = AbortSignal.timeout(90000);
    let count = 0;
    let requested = false;
    let response: Response | undefined;
    let steered = false;
    try {
      signal.throwIfAborted();
      response = await open(config, request, AbortSignal.any([signal, deadline]), socket, () => {
        requested = true;
        report?.('request');
      });
      report?.(socket?.owns(response) ? 'connected' : 'headers');
      let started = false;
      for await (const part of texts(response)) {
        if (part.kind === 'steered') {
          steered = true;
          scanner = new ObjectScanner();
          started = false;
          continue;
        }
        const { text } = part;
        if (!started && text) { started = true; report?.('text'); }
        const steps = scanner.push(text).flatMap(unwrap);
        for (const step of batchCursor ? groupKeys(steps) : steps) {
          count++;
          yield step;
        }
      }
      if (scanner.unfinished) throw new StepError('Your last line was cut off. Use shorter replies.');
      if (!count) throw new StepError('Reply with JSON lines only.');
      return;
    } catch (error) {
      if (requested && (signal.aborted || deadline.aborted)) report?.('cancelled');
      signal.throwIfAborted();
      const reason = error instanceof Transient || error instanceof StepError || error instanceof AgentError ? error.message :
        deadline.aborted ? 'The model took too long to answer.' : 'The model connection was interrupted.';
      // Acceptance can precede both the steered marker and a disconnect.
      if (steered || (response && socket?.wasSteered(response))) {
        if (count) throw new StepError(reason);
        throw new SteeredInterruptedError(reason);
      }
      if (error instanceof AgentError || error instanceof StepError) throw error;
      // Steps already sent must not run twice. The caller observes again instead.
      if (count) throw new StepError(reason);
      if (request.singleAttempt || attempt === 3) throw new AgentError(reason);
      await delay(Math.max(error instanceof Transient ? error.after : 0, 400 * 2 ** attempt), undefined, { signal });
    }
  }
}
