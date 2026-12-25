import { isIPv6 } from 'node:net';

/** What the network around a home or an office may do, compared to one of those. */
const AROUND = 3;

/** Some proxies add the port: 192.0.2.1:5000 or [2001:db8::1]:5000. */
const withoutPort = (address: string) =>
  address.replace(/^\[(.*)\](:\d+)?$/, '$1').replace(/^(\d+(?:\.\d+){3}):\d+$/, '$1');

/** The eight numbers of an IPv6 address, which may end like an IPv4 one. */
function groupsOf(ip: string): number[] {
  const [head = '', tail = ''] = ip.split('::').map((part) =>
    part.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, ...bytes: string[]) => {
      const [a = 0, b = 0, c = 0, d = 0] = bytes.map(Number);
      return `${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
    }),
  );
  const parse = (part: string) =>
    part
      .split(':')
      .filter(Boolean)
      .map((group) => Number.parseInt(group, 16));
  const [before, after] = [parse(head), parse(tail)];
  const zeros = Array<number>(Math.max(0, 8 - before.length - after.length)).fill(0);
  return [...before, ...zeros, ...after];
}

/**
 * The networks that an address counts toward, the smallest first. An IPv4 address is one home or
 * office. With IPv6 most of those get a /56. Some get a /48, which has 256 of them and could also be
 * that many customers, so that one is counted as well.
 */
export function networksOf(address: string): [string, ...string[]] {
  const ip = withoutPort(address).replace(/%.*$/, '');
  if (!isIPv6(ip)) return [ip];
  const groups = groupsOf(ip);
  const [a = 0, b = 0, c = 0, d = 0, , , g = 0, h = 0] = groups;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [[g >> 8, g & 255, h >> 8, h & 255].join('.')];
  }
  const text = (parts: number[]) => parts.map((group) => group.toString(16)).join(':');
  return [`${text([a, b, c, d & 0xff00])}::/56`, `${text([a, b, c])}::/48`];
}

/** One text for all of them, with the largest first. Each can be a hash instead. */
export const joinNetworks = (networks: string[]) => networks.toReversed().join('/');

/**
 * Every limit per address goes through here. Says which networks a caller counts toward, given what
 * `joinNetworks` made of them, and what each of them may do if one home may do `limit`. The one that
 * ends in a slash stands for all callers that start with it.
 */
export function limitsFor(caller: string, limit: number): { network: string; limit: number }[] {
  const end = caller.indexOf('/') + 1;
  const around = { network: caller.slice(0, end), limit: limit * AROUND };
  return [{ network: caller, limit }, ...(end > 0 ? [around] : [])];
}

/** Whether a caller did something as often as it may, or everyone around it more than that. */
export const isAtLimit = (caller: string, limit: number, count: (network: string) => number) =>
  limitsFor(caller, limit).some((each) => count(each.network) >= each.limit);

/** The same for what has to be looked up. */
export async function isAtStoredLimit(
  caller: string,
  limit: number,
  count: (network: string) => Promise<number>,
): Promise<boolean> {
  for (const each of limitsFor(caller, limit)) {
    if ((await count(each.network)) >= each.limit) return true;
  }
  return false;
}
