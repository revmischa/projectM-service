import { spawn } from 'node:child_process';
import { z } from 'zod';
import { REGION } from './stage.ts';

export interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program. What it says is shown, or returned with `quiet`. */
export function run(
  [command = '', ...args]: string[],
  options: { env?: NodeJS.ProcessEnv; quiet?: boolean; input?: string } = {},
): Promise<Output> {
  const output = options.quiet ? 'pipe' : 'inherit';
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env ?? process.env,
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

/**
 * The environment for the AWS CLI and for Alchemy, so that both use the same account: the one that
 * the CLI would use here, for example because of `AWS_PROFILE`.
 */
export async function awsEnvironment(): Promise<NodeJS.ProcessEnv> {
  const { AWS_PROFILE: _, ...env } = process.env;
  const exported = await must(['aws', 'configure', 'export-credentials'], { quiet: true });
  const credentials = credentialsSchema.parse(JSON.parse(exported));
  const identity = ['aws', 'sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'];
  const account = (await must(identity, { quiet: true })).trim();
  return {
    ...env,
    AWS_REGION: REGION,
    AWS_ACCOUNT_ID: account,
    AWS_ACCESS_KEY_ID: credentials.AccessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey,
    ...(credentials.SessionToken ? { AWS_SESSION_TOKEN: credentials.SessionToken } : {}),
    // Alchemy then takes the account from here and nowhere else, and never asks.
    CI: 'true',
    ALCHEMY_TELEMETRY_DISABLED: '1',
  };
}

/** The files of the site, through the AWS CLI because that sends large ones in parts. */
export class Bucket {
  readonly #name: string;
  readonly #env: NodeJS.ProcessEnv;

  constructor(name: string, env: NodeJS.ProcessEnv) {
    this.#name = name;
    this.#env = env;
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

  /** Sends the files with one ending. They never change, so whoever gets one can keep it. */
  async send(folder: string, key: string, ending: string, contentType: string): Promise<void> {
    await must(
      [
        ...['aws', 's3', 'cp', folder, this.#url(key), '--recursive', '--only-show-errors'],
        ...['--exclude', '*', '--include', `*.${ending}`],
        ...['--content-type', contentType],
        ...['--cache-control', 'public, max-age=31536000, immutable'],
      ],
      { env: this.#env },
    );
  }

  /** The names of all files in a folder, from the top. */
  async list(folder: string): Promise<string[]> {
    const args = ['--bucket', this.#name, '--prefix', folder, '--output', 'json'];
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

  async removeFile(key: string): Promise<void> {
    await must(['aws', 's3', 'rm', this.#url(key), '--only-show-errors'], { env: this.#env });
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
