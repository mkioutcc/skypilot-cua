import { once } from 'node:events';
import { createServer } from 'node:http';

/** Steps as the model writes them: one JSON object per line. */
export const lines = steps => steps.map(step => JSON.stringify(step)).join('\n');

export function complete(steps) {
  return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: lines(steps) }] }] };
}

/** Streams each step as its own delta. Pass a gate to hold the rest back. */
export async function stream(res, steps, gate = async () => {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [i, step] of steps.entries()) {
    if (i) await gate(i);
    res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: JSON.stringify(step) + '\n' }) + '\n\n');
  }
  res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed' } }) + '\n\n');
}

/** The text of the last message, which describes the current view. */
export const told = request => request.input.at(-1).content[0].text;

export async function withRouter(reply, use) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    if (req.method === 'GET' && req.url === '/v1/models' && req.headers.authorization === 'Bearer fixture-only') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'vision-b' }, { id: 'vision-a' }] }));
      return;
    }
    if (!['/v1/responses','/v1/chat/completions'].includes(req.url) || req.headers.authorization !== 'Bearer fixture-only') {
      res.writeHead(401).end();
      return;
    }
    const data = JSON.parse(Buffer.concat(parts).toString());
    requests.push(data);
    reply(res, requests.length, data, req.url);
  });
  server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    await use({
      SKYPILOT_MODEL: 'fixture', SKYPILOT_API_KEY: 'fixture-only', SKYPILOT_BASE_URL: url,
      SKYPILOT_CONFIG: '', SKYPILOT_PROVIDER: '', SKYPILOT_EFFORT: '',
      SKYPILOT_HEADLESS: '1', SKYPILOT_CHANNEL: `test-${process.pid}`,
    }, requests);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
