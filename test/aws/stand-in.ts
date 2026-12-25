import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { vi } from 'vitest';

/**
 * Plays AWS. It takes any login, and for S3 any signature, size and part, so what the real one refuses
 * isn't tested here.
 */
const IMAGE =
  'ghcr.io/alchemy-run/floci@sha256:8edbde9f92fc3be8d473fd02c36521d03d28646d949ca701a07b9b6b6cce3456';
const docker = async (...args: string[]) =>
  (await promisify(execFile)('docker', args)).stdout.trim();

export type StandIn = Awaited<ReturnType<typeof startStandIn>>;

export async function startStandIn() {
  const container = await docker('run', '-d', '--rm', '-p', '127.0.0.1::4566', IMAGE);
  const stop = () => docker('stop', '-t', '1', container);
  try {
    const endpoint = `http://${await docker('port', container, '4566/tcp')}`;
    await vi.waitFor(() => fetch(endpoint), { timeout: 30_000, interval: 200 });
    const credentials = { accessKeyId: 'test', secretAccessKey: 'test', sessionToken: 'test' };
    return { config: { endpoint, region: 'us-east-1', credentials }, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
