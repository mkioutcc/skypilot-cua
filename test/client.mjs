import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

export async function invoke(args, env = {}, entry = cli) {
  const child = spawn(process.execPath, [entry, ...args], { env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let error = '';
  child.stdout.on('data', data => output += data);
  child.stderr.on('data', data => error += data);
  const [code] = await once(child, 'close');
  return { code, output: output.trim(), error: error.trim() };
}

export async function withMcp(args, env, use) {
  const client = new Client({ name: 'skypilot-acceptance', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', ...args], env }));
    await use(client, (name, params = {}, options) => client.callTool({ name, arguments: params }, undefined, options));
  } finally {
    await client.close();
  }
}
