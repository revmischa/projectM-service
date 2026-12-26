import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Lambda starts the file at the top, in a folder of its own. The service is meant to be started in its folder, like
 * with `pnpm start`.
 */
const START = `process.chdir(import.meta.dirname);
await import('./src/main.ts');
`;
/** What pnpm notes for itself. It has the time in it, so each package would look like a new one. */
const NOTES = ['.bin', '.modules.yaml', '.pnpm', '.pnpm-workspace-state-v1.json'];

export interface PackageOptions {
  root: string;
  dataDir: string;
  /** Runs a program in this folder. */
  run: (argv: string[], cwd: string) => Promise<unknown>;
}

/**
 * Puts the service into a folder that can run anywhere: its code, the packages that it needs, and the lists of
 * presets. The page and the presets themselves come from S3.
 */
export async function packageService(out: string, { root, dataDir, run }: PackageOptions) {
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, 'data/presets'), { recursive: true });
  for (const name of [
    // The last one only runs in a deploy, also in one that goes back to this version.
    ...['src', 'presets', 'LICENSE', 'scripts/tables.ts'],
    ...['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
  ]) {
    await cp(join(root, name), join(out, name), { recursive: true });
  }
  await cp(join(dataDir, 'presets/index.json'), join(out, 'data/presets/index.json'));
  await writeFile(join(out, 'index.mjs'), START);
  // Without links between folders, which a zip file can't have. None of the packages may run anything.
  const flat = ['--config.node-linker=hoisted', '--ignore-scripts'];
  await run(['pnpm', 'install', '--prod', '--frozen-lockfile', ...flat], out);
  for (const name of NOTES)
    await rm(join(out, 'node_modules', name), { recursive: true, force: true });
}
