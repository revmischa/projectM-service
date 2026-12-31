import { LIMITS, RATE_LIMIT, type Role } from './decide.ts';

/** For someone who doesn't know how the service is built: what happened, what still works, and what to do. */
export interface Mail {
  /** Without the name of the site, which goes in front. SNS takes 100 characters, and no line breaks. */
  subject: string;
  text: string;
}

/** What people call a stage. */
export const siteName = (stage: string) =>
  stage === 'prod' ? 'trackmelt.com' : 'Trackmelt test site';

const NOTHING_TO_DO = 'You have nothing to do.';
const dollars = (amount: number) => `$${amount.toFixed(2)}`;
const byHand = (name: string, rateLimit: number) =>
  `in AWS Lambda, open the function ${name} and set the rate limit of its endpoint to ${rateLimit}.`;
const spentText = (role: Role, spent: number) =>
  `It has cost ${dollars(spent)} today, and its limit is ${dollars(LIMITS[role])} a day.`;

const STOPPED: Record<Role, string> = {
  public: 'Visitors can no longer sign in, upload songs or order videos.',
  back: 'No videos are being made, and payments wait.',
};
const WORKS = 'The page and the sample songs still work.';

export interface Off {
  spent: number;
  /** What the function is called at AWS. */
  name: string;
  isDone: boolean;
  /** Whether the next day will know that it was turned off here. */
  isNoted: boolean;
  isBackOff: boolean;
  /** Whether it was off on another day not long ago, so that a new day doesn't turn it on. */
  staysOff: boolean;
}

export function offMail(
  role: Role,
  { spent, name, isDone, isNoted, isBackOff, staysOff }: Off,
): Mail {
  const cost = spentText(role, spent);
  const turnOn = `To do after midnight UTC, if it is still off: ${byHand(name, RATE_LIMIT)}`;
  if (!isDone) {
    // Without a note, the next day doesn't turn it on again.
    const later = isNoted && !staysOff ? '' : `\n\n${turnOn}`;
    return {
      subject: 'PLEASE ACT: over its cost limit, and still running',
      text: `To do now: ${byHand(name, 0)} That stops the cost.${later}\n\n${cost} Turning it off by itself failed. It tries again every five minutes.`,
    };
  }
  const goesOn =
    role === 'public' && !isBackOff ? ' Videos that were already ordered are still made.' : '';
  const happened = `${cost} So it was turned off for the rest of the day. ${STOPPED[role]} ${WORKS}${goesOn}`;
  if (staysOff) {
    return {
      subject: 'PLEASE ACT: closed to visitors, and stays closed',
      text: `It does not come back by itself this time, since it reached its cost limit on another day in the last 30 days too. Someone may be doing this on purpose, so look at who came before you open it.\n\nTo open it, after midnight UTC: ${byHand(name, RATE_LIMIT)}\n\n${happened}`,
    };
  }
  if (!isNoted) {
    return {
      subject: 'PLEASE ACT TOMORROW: turned off, and may not come back by itself',
      text: `${turnOn}\n\n${happened}`,
    };
  }
  return {
    subject:
      role === 'public'
        ? 'closed to visitors until midnight UTC'
        : 'no new videos until midnight UTC',
    text: `${happened}\n\nIt comes back by itself after midnight UTC. ${NOTHING_TO_DO}`,
  };
}

export const onMail = (role: Role): Mail => ({
  subject: role === 'public' ? 'open to visitors again' : 'videos are being made again',
  text: `It had turned itself off when it reached its cost limit for the day. A new day has begun in UTC, so it is on again. ${NOTHING_TO_DO}`,
});

export const halfMail = (role: Role, spent: number): Mail => ({
  subject: `half of today's cost limit is used (${role === 'public' ? 'visitors' : 'videos'})`,
  text: `${spentText(role, spent)} It still works${
    role === 'public' ? ', except that there are no more free videos today' : ''
  }. If it reaches the limit, it turns itself off until midnight UTC. ${NOTHING_TO_DO}`,
});

export const cleanUpMail = (done: number, reason: string): Mail => ({
  subject: 'old files and accounts are not being cleaned up',
  text: `To do, today or tomorrow: find out why, starting with the reason below.\n\nCleaning up old songs, videos and accounts has failed for more than three hours. It last worked at ${new Date(done).toISOString()}. It tries again every hour.\n\nReason: ${reason}`,
});
