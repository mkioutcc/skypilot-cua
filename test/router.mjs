import { once } from 'node:events';
import { createServer } from 'node:http';

export function complete(decision) {
  return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(decision) }] }] };
}

export async function withRouter(reply, use) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer fixture-only') {
      res.writeHead(401).end();
      return;
    }
    const data = JSON.parse(Buffer.concat(parts).toString());
    requests.push(data);
    reply(res, requests.length, data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    await use({
      SKYPILOT_MODEL: 'fixture', SKYPILOT_API_KEY: 'fixture-only', SKYPILOT_BASE_URL: url,
      SKYPILOT_CONFIG: '', SKYPILOT_PROVIDER: '',
    }, requests);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
