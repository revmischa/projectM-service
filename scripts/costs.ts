// Shows what the videos of the last days took and cost, to set prices with.
import { parseArgs } from 'node:util';
import { databaseOf } from '../src/config.ts';
import { CREDIT_PACK } from '../src/payments/payments.ts';
import { creditIncome, usageByKind } from '../src/service/costs.ts';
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

const store = new Store(await connect(databaseOf(process.env)));
try {
  const usage = usageByKind(await store.rendered(Date.now() - days * 24 * 60 * 60 * 1000), prices);
  if (usage.length === 0) console.log(`No videos were made in the last ${days} days`);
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
} finally {
  await store.close();
}
