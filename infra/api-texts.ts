import { createApp } from '../src/api/app.ts';
import type { RenderService } from '../src/service/service.ts';
import type { SignIn } from '../src/service/sign-in.ts';

const NAMES = ['openapi.json', 'llms.txt'];

/**
 * How the API describes itself, as files. The page comes from S3, so these do too. Neither of them needs an
 * account or a database, only whether there is something for sale.
 */
export async function apiTexts(): Promise<Map<string, Buffer>> {
  const app = createApp({
    service: { creditsForSale: false } as RenderService,
    signIn: { origin: 'https://localhost' } as unknown as SignIn,
    ...{ clientIp: () => '', log: () => {} },
  });
  const texts = new Map<string, Buffer>();
  for (const name of NAMES) {
    const response = await app.request(`/${name}`);
    if (!response.ok) throw new Error(`${name} could not be written: ${await response.text()}`);
    texts.set(name, Buffer.from(await response.arrayBuffer()));
  }
  return texts;
}
