import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { z } from 'zod';
import type { Files } from './commands.ts';
import { contentType } from './headers.ts';
import { checkPlace, readSettings } from './settings.ts';

export interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program. What it says is shown, or returned with `quiet`. */
export function run(
  [command = '', ...args]: string[],
  options: { env?: NodeJS.ProcessEnv; quiet?: boolean; input?: string; cwd?: string } = {},
): Promise<Output> {
  const output = options.quiet ? 'pipe' : 'inherit';
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env ?? process.env,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: ['pipe', output, output],
    });
    const texts = { stdout: '', stderr: '' };
    child.stdout?.on('data', (data: Buffer) => {
      texts.stdout += data.toString();
    });
    child.stderr?.on('data', (data: Buffer) => {
      texts.stderr += data.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, ...texts }));
    child.stdin?.end(options.input ?? '');
  });
}

/**
 * For a program that opens its input at `/dev/stdin`. Node connects it to a socket, which can't be opened like
 * that, and `cat` to a pipe, which can.
 */
export const withPipe = (argv: string[]) => ['sh', '-c', 'cat | "$@"', 'sh', ...argv];

export async function must(...[argv, options]: Parameters<typeof run>): Promise<string> {
  const { code, stdout, stderr } = await run(argv, options);
  if (code !== 0) throw new Error(`${argv.slice(0, 4).join(' ')} failed (${code})\n${stderr}`);
  return stdout;
}

const credentialsSchema = z.object({
  AccessKeyId: z.string(),
  SecretAccessKey: z.string(),
  SessionToken: z.string().optional(),
});

/** What the AWS CLI goes by here, for example because of `AWS_PROFILE`. */
async function regionOfCli(): Promise<string | null> {
  const { AWS_REGION, AWS_DEFAULT_REGION } = process.env;
  if (AWS_REGION || AWS_DEFAULT_REGION) return AWS_REGION || AWS_DEFAULT_REGION || null;
  const { stdout } = await run(['aws', 'configure', 'get', 'region'], { quiet: true });
  return stdout.trim() || null;
}

async function accountOf(env: NodeJS.ProcessEnv): Promise<string> {
  const identity = ['aws', 'sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'];
  return (await must(identity, { env, quiet: true })).trim();
}

/**
 * The environment for the AWS CLI, with the account that the settings name, or this stops. It has
 * no credentials of its own, so that the CLI can renew them during a long upload.
 */
export async function awsEnvironment(): Promise<NodeJS.ProcessEnv> {
  const settings = readSettings(process.env);
  const account = await accountOf(process.env);
  checkPlace(settings, { account, region: await regionOfCli() });
  return { ...process.env, AWS_REGION: settings.SITE_AWS_REGION, AWS_ACCOUNT_ID: account };
}

/** The same for Alchemy, which gets the credentials that the AWS CLI has now. */
export async function alchemyEnvironment(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const exported = await must(['aws', 'configure', 'export-credentials'], { env, quiet: true });
  const credentials = credentialsSchema.parse(JSON.parse(exported));
  const fixed = {
    ...env,
    AWS_PROFILE: undefined,
    AWS_ACCESS_KEY_ID: credentials.AccessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey,
    AWS_SESSION_TOKEN: credentials.SessionToken,
    // Alchemy then takes the account from here and nowhere else, and never asks.
    CI: 'true',
    ALCHEMY_TELEMETRY_DISABLED: '1',
  };
  if ((await accountOf(fixed)) !== env.AWS_ACCOUNT_ID) {
    throw new Error('The AWS CLI uses another account than at the start');
  }
  return fixed;
}

/** The files of the site, through the AWS CLI because that sends large ones in parts. */
export class Bucket implements Files {
  readonly #name: string;
  readonly #env: NodeJS.ProcessEnv;
  /** Where the files are on this computer, laid out like the bucket. */
  readonly #from: string;

  constructor(name: string, env: NodeJS.ProcessEnv, from: string) {
    this.#name = name;
    this.#env = env;
    this.#from = from;
  }

  /** Null if there is no such file. */
  async read(key: string): Promise<string | null> {
    const { code, stdout, stderr } = await run(['aws', 's3', 'cp', this.#url(key), '-'], {
      env: this.#env,
      quiet: true,
    });
    if (code === 0) return stdout;
    if (/\(404\)|NoSuchKey/.test(stderr)) return null;
    throw new Error(`Could not read ${key}\n${stderr}`);
  }

  async write(key: string, text: string): Promise<void> {
    const args = ['--content-type', 'application/json', '--cache-control', 'no-store'];
    await must(['aws', 's3', 'cp', '-', this.#url(key), ...args], {
      ...{ env: this.#env, quiet: true, input: text },
    });
  }

  /** The files never change, so CloudFront can keep them, and none is ever replaced. */
  async send(folder: string): Promise<void> {
    const from = join(this.#from, folder);
    const names = await this.names(folder);
    const endings = new Set(names.flatMap((name) => /\.(\w+)$/.exec(name)?.[1] ?? []));
    for (const ending of endings) {
      await must(
        [
          ...['aws', 's3', 'cp', from, this.#url(folder), '--recursive', '--only-show-errors'],
          ...['--no-overwrite', '--exclude', '*', '--include', `*.${ending}`],
          ...['--content-type', contentType(`.${ending}`)],
          ...['--cache-control', 'public, max-age=31536000, immutable'],
        ],
        { env: this.#env },
      );
    }
  }

  async names(folder: string): Promise<string[]> {
    const from = join(this.#from, folder);
    const entries = await readdir(from, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(from, join(entry.parentPath, entry.name)));
  }

  /** The names of all files, from the top. */
  async list(): Promise<string[]> {
    const args = ['--bucket', this.#name, '--output', 'json'];
    const query = ['--query', 'Contents[].Key'];
    const text = await must(['aws', 's3api', 'list-objects-v2', ...args, ...query], {
      ...{ env: this.#env, quiet: true },
    });
    return (
      z
        .array(z.string())
        .nullable()
        .parse(JSON.parse(text || 'null')) ?? []
    );
  }

  async removeFolder(folder: string): Promise<void> {
    await must(['aws', 's3', 'rm', this.#url(`${folder}/`), '--recursive', '--only-show-errors'], {
      env: this.#env,
    });
  }

  #url(key: string) {
    return `s3://${this.#name}/${key}`;
  }
}
