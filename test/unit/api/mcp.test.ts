import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { FakePayments } from '../../../src/payments/fake.ts';
import { uploadKey } from '../../../src/storage/storage.ts';
import { harness } from '../service/harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
let app: ReturnType<typeof createApp>;
let client: Client;

beforeEach(async () => {
  h = await harness();
  const payments = new FakePayments('http://x');
  app = createApp({ service: h.service, payments, clientIp: () => '192.0.2.1', log: () => {} });
  const { apiKey } = h.service.createAccount('192.0.2.1');
  client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL('http://x/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${apiKey}` } },
    fetch: async (url, init) => app.request(url, init),
  });
  // The SDK's own types disagree under exactOptionalPropertyTypes.
  await client.connect(transport as Transport);
});
afterEach(async () => {
  await client.close();
  await h.close();
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const { content, isError } = await client.callTool({ name, arguments: args });
  const [first] = content as { text: string }[];
  return { isError: isError ?? false, ...JSON.parse(first?.text ?? '') };
}

it('lists its tools', async () => {
  const { tools } = await client.listTools();
  expect(tools.map(({ name }) => name).sort()).toEqual([
    ...['buy_credits', 'create_render', 'create_upload', 'delete_video', 'get_account'],
    ...['get_render', 'list_renders', 'retry_render', 'search_presets'],
  ]);
  expect(client.getInstructions()).toContain('create_upload');
});

it('makes, retries and deletes a video', async () => {
  const upload = await call('create_upload');
  await h.storage.receive(uploadKey(upload.id), new Blob(['song']).stream(), upload.maxBytes);
  const { presets, total } = await call('search_presets', { category: 'A', limit: 2 });
  expect([presets.length, total]).toEqual([2, 10]);
  const ids = presets.map(({ id }: { id: string }) => id);

  const { id } = await call('create_render', {
    uploadId: upload.id,
    presets: { mode: 'list', ids },
  });
  expect(await call('get_render', { id })).toMatchObject({ status: 'queued', videoUrl: null });
  await h.worker.runOnce();
  expect((await call('get_render', { id })).videoUrl).toContain(id);

  const retried = await call('retry_render', { id, drop: [ids[0]], idempotencyKey: 'a' });
  const repeated = await call('retry_render', { id, drop: [ids[0]], idempotencyKey: 'a' });
  expect(repeated.id).toBe(retried.id);
  expect((await call('list_renders')).renders).toHaveLength(2);
  expect(await call('delete_video', { id })).toMatchObject({ deleted: id });
  expect(await call('get_account')).toMatchObject({ freeRendersLeft: 1 });
});

it('answers with errors an agent can act on', async () => {
  expect(await call('get_render', { id: 'x' })).toMatchObject({
    isError: true,
    error: { code: 'not_found' },
  });
  expect((await call('buy_credits')).url).toContain('/fake-checkout');
});

it('hides unexpected errors', async () => {
  h.service.freeRendersLeft = () => {
    throw new Error('/home/secret');
  };
  const { isError, error } = await call('get_account');
  expect([isError, error.code]).toEqual([true, 'internal']);
  expect(JSON.stringify(error)).not.toContain('secret');
});

it('refuses a long list of calls, and bodies that are not JSON', async () => {
  const { apiKey } = h.service.createAccount('192.0.2.1');
  const send = async (body: string) => {
    const headers = { authorization: `Bearer ${apiKey}` };
    const response = await app.request('/mcp', { method: 'POST', headers, body });
    const { error } = (await response.json()) as { error: { code: string } };
    return [response.status, error.code];
  };
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  expect(await send(JSON.stringify(Array(6).fill(call)))).toEqual([400, 'invalid_request']);
  expect(await send('{')).toEqual([400, 'invalid_request']);
});

it('needs a key', async () => {
  expect((await app.request('/mcp', { method: 'POST', body: '{}' })).status).toBe(401);
});
