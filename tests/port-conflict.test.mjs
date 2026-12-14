import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createApp } from '../server/app.mjs';
import { INSTRUCTIONS } from '../integrations/mcp-server.mjs';

const require = createRequire(import.meta.url);
const { identifyPortOwner, waitForPortRelease, portConflictMessage } = require('../desktop/port-conflict.cjs');

async function service(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daylight-port-'));
  const app = await createApp({ dataDir, startScheduler: false, codexInfo: { available: false }, ...options });
  const url = await app.listen(0);
  t.after(async () => { await app.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  return { app, port: Number(new URL(url).port), dataDir };
}

const jsonFetch = routes => async url => {
  const body = routes[new URL(url).pathname];
  if (body === undefined) return { ok: false, json: async () => ({ error: 'Not found' }) };
  return { ok: true, json: async () => body };
};

test('a source web service on the port names its process and data file', async (t) => {
  const { app, port } = await service(t);
  const owner = await identifyPortOwner(port, { ownPid: -1 });
  assert.deepEqual(owner, { kind: 'source', pid: process.pid, dataPath: app.store.filename });
  const message = portConflictMessage(port, owner);
  assert.match(message, new RegExp(`进程 ${process.pid}`));
  assert.match(message, /不会出现在桌面版中/);
});

test('the desktop app\'s own service is never offered for stopping', async (t) => {
  const { port } = await service(t, { runtime: 'desktop' });
  assert.deepEqual(await identifyPortOwner(port), { kind: 'desktop' });
});

test('older Daylight services without an identity are recognised but not stopped', async () => {
  const owner = await identifyPortOwner(4317, { fetchImpl: jsonFetch({ '/api/bootstrap': { tasks: [], projects: [], csrfToken: 'x' } }) });
  assert.deepEqual(owner, { kind: 'daylight' });
  assert.match(portConflictMessage(4317, owner), /Stop-Daylight\.cmd/);
  const self = await identifyPortOwner(4317, { ownPid: 42,
    fetchImpl: jsonFetch({ '/api/identity': { app: 'daylight', runtime: 'source', pid: 42 } }) });
  assert.equal(self.kind, 'daylight');
});

test('other programs on the port, and a freed port, read as other', async (t) => {
  assert.deepEqual(await identifyPortOwner(4317, { fetchImpl: jsonFetch({}) }), { kind: 'other' });
  const { app, port } = await service(t);
  await app.close();
  assert.equal(await waitForPortRelease(port, { timeoutMs: 1000 }), true);
});

test('the MCP bridge tells assistants not to start a server when Daylight is closed', async (t) => {
  assert.match(INSTRUCTIONS, /Never start a Daylight server yourself/);
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../integrations/mcp-server.mjs', import.meta.url))],
    env: { ...process.env, DAYLIGHT_URL: 'http://127.0.0.1:9' }, stderr: 'pipe' });
  const client = new Client({ name: 'daylight-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({ name: 'daylight_status', arguments: {} });
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.match(text, /open the Daylight desktop app/);
  assert.match(text, /Do not start a Daylight server yourself/);
  assert.doesNotMatch(text, /run Start-Daylight\.cmd/);
});
