import { expect, it } from 'vitest';
import { must, withPipe } from '../../../infra/aws.ts';

// With real programs, unlike in `cloud.test.ts`: whether they can open what they are sent is up to the system.
it('sends a program what it opens at /dev/stdin, and says how it went', async () => {
  const input = 'a secret\nin two lines\n';
  expect(await must(withPipe(['cat', '/dev/stdin']), { quiet: true, input })).toBe(input);
  const failing = must(withPipe(['sh', '-c', 'cat; echo no >&2; exit 3']), { quiet: true, input });
  await expect(failing).rejects.toThrow(/\(3\)\nno/);
});
