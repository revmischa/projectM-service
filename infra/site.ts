import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { awsEnvironment } from './aws.ts';
import { build } from './build.ts';
import { AwsSite } from './cloud.ts';
import { commands } from './commands.ts';
import { stageSchema } from './stage.ts';

const OUT = join(import.meta.dirname, '../dist/site');
const ALLOW_FEWER = '--allow-fewer';

async function main(args: string[]) {
  const [name = '', stageName, ...rest] = args.filter((arg) => arg !== ALLOW_FEWER);
  const buildSite = () => build(OUT, process.env);
  if (name === 'build') {
    const release = await buildSite();
    console.log(await readFile(join(OUT, 'releases', `${release.id}.json`), 'utf8'));
    return;
  }
  const command = Object.entries(commands).find(([known]) => known === name)?.[1];
  const stage = stageSchema.safeParse(stageName).data;
  if (!command || !stage || rest.length > 0) {
    throw new Error(
      `pnpm site build, or pnpm site ${Object.keys(commands).join('|')} dev|prod [${ALLOW_FEWER}]`,
    );
  }
  await command(new AwsSite(stage, await awsEnvironment(), OUT), {
    ...{ build: buildSite, log: console.log, allowFewer: args.includes(ALLOW_FEWER) },
  });
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
