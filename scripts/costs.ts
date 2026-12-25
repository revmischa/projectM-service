// Shows what the videos of the last days took and cost, to set prices with.
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { databaseOf } from '../src/config.ts';
import { CREDIT_PACK } from '../src/payments/payments.ts';
import { creditIncome, kindOf, usageByKind } from '../src/service/costs.ts';
import { connect } from '../src/service/database.ts';
import { Store } from '../src/service/store.ts';

const { values } = parseArgs({
  options: {
    days: { type: 'string', default: '30' },
    /** What the machine costs, in dollars. */
    'per-hour': { type: 'string' },
    /** Of storage, in dollars. S3 in the US by default. */
    'per-gb-month': { type: 'string', default: '0.023' },
    /** Of a payment: percent and cents. */
    fee: { type: 'string', default: '2.9+30' },
    /** Length of the song that the last columns are for, in minutes. */
    minutes: { type: 'string', default: '4' },
  },
});
const number = (name: string, text: string) => {
  const value = Number(text);
  if (text.trim() === '' || !(value >= 0)) throw new Error(`--${name} has to be a number`);
  return value;
};
const days = number('days', values.days);
const minutes = number('minutes', values.minutes);
const perGbMonth = number('per-gb-month', values['per-gb-month']);
const hourly = values['per-hour'];
const prices =
  hourly === undefined ? undefined : { perHour: number('per-hour', hourly), perGbMonth };
const [percent = '', cents = ''] = values.fee.split('+');
const income = creditIncome(CREDIT_PACK, {
  percent: number('fee', percent),
  cents: number('fee', cents),
});

process.umask(0o077);
const database = databaseOf(process.env);
if (!database.url) {
  // Opening it would make a new one.
  const folder = join(database.dataDir, 'database');
  await access(folder).catch(() => {
    console.error(`There is no database in ${folder}. Set DATA_DIR or DATABASE_URL`);
    process.exit(1);
  });
}
const store = new Store(await connect(database));
try {
  const rendered = await store.rendered(Date.now() - days * 24 * 60 * 60 * 1000);
  const usage = usageByKind(rendered, prices);
  if (usage.length === 0) console.log(`No videos were finished in the last ${days} days`);
  else {
    const song = `A ${minutes} minute song`;
    console.log(
      `| Kind | Videos | Failed | Minutes | Machine seconds a minute | MB a minute | ${song} costs | and brings in |`,
    );
    console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const one of usage) {
      const cells = [
        ...[one.kind, one.videos, one.failed, one.minutes.toFixed(1)],
        ...[one.machineSeconds.toFixed(0), one.megabytes.toFixed(0)],
        one.cost === null ? '' : `$${(one.cost * minutes).toFixed(3)}`,
        one.credits === 0 ? 'free' : `$${(one.credits * income).toFixed(2)}`,
      ];
      console.log(`| ${cells.join(' | ')} |`);
    }
    if (!prices)
      console.log('\nWith --per-hour <dollars> for the machine, it also says what they cost.');
  }
  const kinds = new Set(usage.map(({ kind }) => kind));
  const lost = rendered.filter(({ spec }) => !kinds.has(kindOf(spec)));
  if (lost.length > 0) {
    const machineMinutes = lost.reduce((sum, { tookMs }) => sum + tookMs, 0) / 60_000;
    const which = [...new Set(lost.map(({ spec }) => kindOf(spec)))].join(', ');
    console.log(
      `\nNot included: ${lost.length} failed in ${which}, where none was finished. They took ${machineMinutes.toFixed(1)} minutes`,
    );
  }
} finally {
  await store.close();
}
