import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { Log } from '../log.ts';
import { CREDIT_PACK, type Payments } from '../payments/payments.ts';
import { ServiceError } from '../service/errors.ts';
import type { Caller, RenderService } from '../service/service.ts';
import {
  createRenderSchema,
  createUploadSchema,
  presetQuerySchema,
  retrySchema,
  toAccountView,
  toPresetView,
  toRenderView,
  toRenderViews,
  toUploadView,
} from './schemas.ts';

const instructions = `Turns songs into projectM music visualization videos.
Order: create_upload, PUT the audio file to the URL it returns, create_render, then get_render every
few seconds until it is done. Results vary a lot, so offer to retry_render the parts the person
doesn't like. Try things in 720p, which is free, before spending credits on 1080p or 4k.`;

/** In one request. Clients rarely send more than one. */
const MAX_CALLS = 5;

const idempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe('Any unique text. Repeating a call with the same key returns the first render');
const uploadId = z.string().describe('The id of an upload');
const renderId = z.string().describe('The id of a render');

interface McpOptions {
  service: RenderService;
  caller: Caller;
  payments?: Payments;
  log: Log;
}

/** Answers one MCP request. There are no sessions, so any instance can take the next one. */
export async function handleMcp(
  request: Request,
  { service, caller, payments, log }: McpOptions,
): Promise<Response> {
  const { account } = caller;
  const body: unknown = await request.json().catch(() => {
    throw new ServiceError('invalid_request', 'The body is not JSON');
  });
  if (Array.isArray(body) && body.length > MAX_CALLS) {
    throw new ServiceError('invalid_request', `Send up to ${MAX_CALLS} calls in one request`);
  }
  const server = new McpServer({ name: 'trackmelt', version: '1' }, { instructions });
  const answer = (tool: string, work: () => object | Promise<object>) =>
    toAnswer(work, (error) => {
      const details = { level: 'error', route: 'POST /mcp', tool };
      log('request failed', { ...details, error: (error as Error).stack ?? String(error) });
    });
  const view = (render: Parameters<typeof toRenderView>[1]) => toRenderView(service, render);
  const reading = { annotations: { readOnlyHint: true } };

  server.registerTool(
    'get_account',
    { description: 'Credits and free renders left today', ...reading },
    () => answer('get_account', () => toAccountView(service, account)),
  );
  server.registerTool(
    'create_upload',
    {
      description: 'Get a URL to PUT an audio file to, as the raw request body',
      inputSchema: createUploadSchema,
    },
    ({ bytes }) =>
      answer('create_upload', async () => toUploadView(await service.createUpload(caller, bytes))),
  );
  server.registerTool(
    'search_presets',
    {
      description: `Find presets, the visual styles. Categories: ${service.catalog
        .categories()
        .map(({ name }) => name)
        .join(', ')}`,
      inputSchema: presetQuerySchema,
      ...reading,
    },
    ({ category, search, ...page }) =>
      answer('search_presets', () => {
        const filter = { categories: category?.split(','), search };
        const { total, presets } = service.catalog.page(filter, page);
        return { total, presets: presets.map(toPresetView) };
      }),
  );
  server.registerTool(
    'create_render',
    {
      description:
        'Start making a video from an upload. 1080p, 4k and 60 fps cost credits, 720p at 30 fps is free. 4k may be limited to 30 fps, 5 minute songs and a few videos a day, and is kept for 3 days then',
      inputSchema: createRenderSchema.extend({ idempotencyKey }),
    },
    ({ uploadId, presets: selection, idempotencyKey: key, ...spec }) =>
      answer('create_render', async () =>
        view(
          await service.createRender(
            { ...caller, idempotencyKey: key },
            { uploadId, spec, selection },
          ),
        ),
      ),
  );
  server.registerTool(
    'get_render',
    {
      description: 'Status of a video, the presets in it, and a download link once it is done',
      inputSchema: z.strictObject({ id: renderId }),
      ...reading,
    },
    ({ id }) => answer('get_render', async () => view(await service.getRender(account, id))),
  );
  server.registerTool(
    'list_renders',
    { description: 'The latest 50 videos, newest first', ...reading },
    () =>
      answer('list_renders', async () => ({
        renders: await toRenderViews(service, await service.listRenders(account, 50)),
      })),
  );
  server.registerTool(
    'retry_render',
    {
      description:
        'Make a video again with other presets. Give `keep` or `drop` to replace only some. Costs the same as the first one',
      inputSchema: retrySchema.extend({ id: renderId, idempotencyKey }),
    },
    ({ id, keep, drop, idempotencyKey: key }) =>
      answer('retry_render', async () =>
        view(await service.retryRender({ ...caller, idempotencyKey: key }, id, { keep, drop })),
      ),
  );
  server.registerTool(
    'delete_video',
    {
      description:
        'Delete a finished video, which cannot be undone, or cancel one that is still waiting',
      inputSchema: z.strictObject({ id: renderId }),
      annotations: { destructiveHint: true },
    },
    ({ id }) =>
      answer('delete_video', async () => {
        await service.deleteVideo(account, id);
        return { deleted: id };
      }),
  );
  server.registerTool(
    'delete_upload',
    {
      description: 'Delete an uploaded file now. Otherwise that happens after three days',
      inputSchema: z.strictObject({ id: uploadId }),
      annotations: { destructiveHint: true },
    },
    ({ id }) =>
      answer('delete_upload', async () => {
        await service.deleteUpload(account, id);
        return { deleted: id };
      }),
  );
  server.registerTool(
    'delete_account',
    {
      description:
        'Delete all files, all videos, the credits that are left and the key. Cannot be undone, so ask the person first. If the account has a sign-in, only the person can do it, on the website',
      annotations: { destructiveHint: true },
    },
    () =>
      answer('delete_account', async () => {
        await service.deleteAccount(account);
        return { deleted: account.id };
      }),
  );
  if (payments) {
    const price = `${CREDIT_PACK.credits} credits for $${CREDIT_PACK.usdCents / 100}`;
    server.registerTool(
      'buy_credits',
      {
        description: `Get a link to a page where a person can buy ${price}. Nothing is charged yet`,
      },
      () => answer('buy_credits', () => payments.createCheckout(account.id)),
    );
  }

  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request, { parsedBody: body });
}

/** Problems the agent can fix are part of the answer. Anything else stays out of it. */
/** `failed` hears of our own mistakes, which the answer doesn't describe. */
async function toAnswer(work: () => object | Promise<object>, failed: (error: unknown) => void) {
  const text = (value: object) => [{ type: 'text' as const, text: JSON.stringify(value) }];
  try {
    return { content: text(await work()) };
  } catch (error) {
    const known = error instanceof ServiceError ? error : undefined;
    if (!known) failed(error);
    const { code, message } = known ?? {
      code: 'internal',
      message: 'Something went wrong on our side',
    };
    return { content: text({ error: { code, message, details: known?.details } }), isError: true };
  }
}
