import { beforeEach, describe, expect, test } from 'vitest';
import { SyncError } from '../../src/core/errors.ts';
import { HttpClient } from '../../src/http/client.ts';
import type { HttpRequest, HttpResponse, Send } from '../../src/http/types.ts';

const reply = (status: number, headers: Record<string, string> = {}, body = ''): HttpResponse => ({ status, headers, bytes: new TextEncoder().encode(body) });
const GET: HttpRequest = { method: 'GET', url: 'https://cloud.example.com/dav/files/ada/n.md', headers: { authorization: 'Basic c2VjcmV0' } };
const EXPECT = { ok: [200], doing: 'read n.md', key: 'n.md' };

let waits: number[];
let sent: HttpRequest[];
/** Replies in order; the last one repeats. `null` means no reply came. */
const scripted = (...replies: (HttpResponse | null)[]): Send => async (request) => {
  const next = replies[Math.min(sent.length, replies.length - 1)];
  sent.push(request);
  if (!next) throw new Error('net::ERR');
  return next;
};
const client = (send: Send, atOnce?: number): HttpClient =>
  new HttpClient({ send, ...(atOnce ? { atOnce } : {}), random: () => 0.5, sleep: async (ms) => void waits.push(ms) });
const failure = async (promise: Promise<unknown>): Promise<SyncError> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(SyncError);
  return error as SyncError;
};
/** Sends that wait until they are let go. */
function held(): { send: Send; waiting: ((r: HttpResponse) => void)[]; most: () => number } {
  const waiting: ((r: HttpResponse) => void)[] = [];
  let now = 0;
  let most = 0;
  const send: Send = (request) => {
    sent.push(request);
    most = Math.max(most, ++now);
    return new Promise((resolve) => waiting.push((r) => (now--, resolve(r))));
  };
  return { send, waiting, most: () => most };
}
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  waits = [];
  sent = [];
});

test('an expected status comes back as it is', async () => {
  const response = reply(207, { etag: 'x' }, 'body');
  expect(await client(scripted(response)).request(GET, { ...EXPECT, ok: [200, 207] })).toBe(response);
});

describe('errors that trying again will not fix', () => {
  test.each([[403, 'refused'], [415, 'refused']])('%i is "%s", if Nextcloud itself says so', async (status, code) => {
    const words = '<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:message>No</s:message></d:error>';
    expect(await failure(client(scripted(reply(status, {}, words))).request(GET, EXPECT))).toMatchObject({ code });
    expect(await failure(client(scripted(reply(status, {}, '<html>Blocked</html>'))).request(GET, EXPECT))).toMatchObject({ code: 'server' });
    expect(sent).toHaveLength(2);
  });
  test.each([[401, 'sign-in'], [404, 'not-found'], [409, 'not-found'], [412, 'changed'], [413, 'no-space'], [507, 'no-space'], [418, 'server']])('%i is "%s"', async (status, code) => {
    expect(await failure(client(scripted(reply(status))).request(GET, EXPECT))).toMatchObject({ code, key: 'n.md' });
    expect(sent).toHaveLength(1);
  });
  test('unavailable', async () => {
    const error = await failure(client(scripted(reply(503, { 'x-nextcloud-maintenance-mode': '1' }))).request(GET, EXPECT));
    expect(error).toMatchObject({ code: 'unavailable', message: expect.stringMatching(/maintenance/) });
    expect(sent).toHaveLength(1);
  });
});

describe('trying again', () => {
  test.each([[423, 'busy'], [429, 'busy'], [500, 'server'], [502, 'server'], [503, 'server'], [504, 'server'], [null, 'offline']])('after %s: four more times, then "%s"', async (status, code) => {
    const send = scripted(status === null ? null : reply(status));
    expect(await failure(client(send).request(GET, EXPECT))).toMatchObject({ code, key: 'n.md' });
    expect(sent).toHaveLength(5);
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
  });
  test('and then it works', async () => {
    expect((await client(scripted(reply(503), null, reply(200))).request(GET, EXPECT)).status).toBe(200);
    expect(waits).toEqual([1000, 2000]);
  });
  test('waits vary between half and one and a half times', async () => {
    for (const [random, first] of [[0, 500], [0.999, 1499]] as const) {
      waits = [];
      sent = [];
      await new HttpClient({ send: scripted(reply(503), reply(200)), random: () => random, sleep: async (ms) => void waits.push(ms) }).request(GET, EXPECT);
      expect(Math.floor(waits[0] ?? 0)).toBe(first);
    }
  });
  test('the server says how long to wait', async () => {
    await client(scripted(reply(429, { 'retry-after': '7' }), reply(200))).request(GET, EXPECT);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(6900);
    expect(waits[0]).toBeLessThanOrEqual(7000);
    waits = [];
    sent = [];
    await client(scripted(reply(503, { 'retry-after': new Date(Date.now() + 9000).toUTCString() }), reply(200))).request(GET, EXPECT);
    expect(waits[0]).toBeGreaterThan(7000);
    expect(waits[0]).toBeLessThanOrEqual(9000);
  });
  test('a long wait is not waited for, and nothing is sent until it is over', async () => {
    let now = 1000;
    const http = new HttpClient({ send: scripted(reply(429, { 'retry-after': '61' }), reply(200)), sleep: async (ms) => void waits.push(ms), now: () => now });
    for (let i = 0; i < 20; i++) expect(await failure(http.request(GET, EXPECT))).toMatchObject({ code: 'unavailable' });
    expect([sent.length, waits]).toEqual([1, []]);
    now += 61_000;
    expect((await http.request(GET, EXPECT)).status).toBe(200);
  });
  test('a wait is for all requests, not only for the one that was told', async () => {
    let now = 0;
    const times: number[] = [];
    let told = false;
    const http = new HttpClient({
      now: () => now,
      random: () => 0.5,
      sleep: async (ms) => void (now = Math.max(now, now + ms)),
      send: async () => {
        times.push(now);
        if (told) return reply(200);
        told = true;
        return reply(503, { 'retry-after': '5' });
      },
    });
    await http.request(GET, EXPECT);
    await Promise.all(Array.from({ length: 10 }, () => http.request(GET, EXPECT)));
    expect(times[0]).toBe(0);
    expect(times.slice(1).every((t) => t >= 5000)).toBe(true);
  });
  test('a server that does not recover is left alone', async () => {
    let now = 0;
    const http = new HttpClient({ send: scripted(reply(503)), now: () => now, sleep: async () => {} });
    const codes = await Promise.all(Array.from({ length: 200 }, async () => (await failure(http.request(GET, EXPECT))).code));
    expect(sent.length).toBeLessThan(40);
    expect(codes.at(-1)).toBe('unavailable');
    const before = sent.length;
    now += 61_000;
    await failure(http.request(GET, EXPECT));
    expect(sent.length).toBe(before + 1);
  });
  test('one good answer in between, and it goes on', async () => {
    const http = new HttpClient({ send: async (request) => (sent.push(request), reply(request.url === 'good' ? 200 : 500)), sleep: async () => {} });
    for (let i = 0; i < 6; i++) {
      expect(await failure(http.request(GET, EXPECT))).toMatchObject({ code: 'server' });
      await http.request({ ...GET, url: 'good' }, EXPECT);
    }
  });
  test('a request that hangs counts as no reply', async () => {
    const hangs: Send = (request) => (sent.push(request), new Promise(() => {}));
    const timeouts: number[] = [];
    const timer = (ms: number, ring: () => void): (() => void) => (timeouts.push(ms), queueMicrotask(ring), () => {});
    const http = new HttpClient({ send: hangs, timer, sleep: async () => {} });
    const body = new Uint8Array(1_000_000);
    expect(await failure(http.request({ ...GET, method: 'PUT', body }, EXPECT))).toMatchObject({ code: 'offline' });
    expect(timeouts).toEqual(Array(5).fill(50_000));
  });
});

describe('big transfers over a slow line', () => {
  const hanging = (): { http: HttpClient; timeouts: number[] } => {
    const timeouts: number[] = [];
    const timer = (ms: number, ring: () => void): (() => void) => (timeouts.push(ms), queueMicrotask(ring), () => {});
    return { http: new HttpClient({ send: (request) => (sent.push(request), new Promise(() => {})), timer, sleep: async () => {} }), timeouts };
  };
  test('get time for their size, whichever way they go', async () => {
    const { http, timeouts } = hanging();
    await failure(http.request({ ...GET, method: 'PUT', body: new Uint8Array(10_000_000) }, EXPECT));
    await failure(http.request(GET, { ...EXPECT, size: 26_000_000 }));
    expect(timeouts).toEqual([230_000, 550_000]);
  });
  test('are not tried again at once, and say what is wrong', async () => {
    const { http } = hanging();
    expect(await failure(http.request(GET, { ...EXPECT, size: 26_000_000 }))).toMatchObject({ code: 'stuck', key: 'n.md', message: expect.stringMatching(/too long/) });
    expect(await failure(http.request(GET, { ...EXPECT, patience: 120_000 }))).toMatchObject({ code: 'stuck' });
    expect(sent).toHaveLength(2);
  });
  test('make the client do less at once', async () => {
    const { http } = hanging();
    await failure(http.request(GET, { ...EXPECT, size: 26_000_000 }));
    const requests = Array.from({ length: 4 }, () => failure(http.request(GET, { ...EXPECT, size: 26_000_000 })));
    expect(sent).toHaveLength(3);
    await Promise.all(requests);
  });
});

describe('several at once', () => {
  test('at most four, in the order they were asked', async () => {
    const { send, waiting, most } = held();
    const http = client(send);
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => http.request({ ...GET, url: String(i) }, EXPECT)));
    await tick();
    expect(sent).toHaveLength(4);
    for (let i = 0; i < 10; i++) {
      waiting[i]?.(reply(200));
      await tick();
    }
    await all;
    expect(most()).toBe(4);
    expect(sent.map((r) => r.url)).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
  });

  test('fewer after the server was busy, and slowly more again', async () => {
    const { send, waiting } = held();
    const http = client(send);
    const requests = Array.from({ length: 80 }, () => http.request(GET, EXPECT));
    await tick();
    let answered = 0;
    const answer = async (status: number): Promise<void> => {
      waiting[answered++]?.(reply(status));
      await tick();
    };
    const underWay = (): number => waiting.length - answered;
    await answer(429);
    for (let i = 0; i < 5; i++) await answer(200);
    expect(underWay()).toBe(2);
    for (let i = 0; i < 20; i++) await answer(200);
    expect(underWay()).toBe(3);
    for (let i = 0; i < 40; i++) await answer(200);
    expect(underWay()).toBe(4);
    while (answered < waiting.length) await answer(200);
    await Promise.all(requests);
  });

  test('a request that waits to try again does not hold up the others', async () => {
    let release = (): void => {};
    const send = scripted(reply(503), reply(200));
    const http = new HttpClient({ send, atOnce: 1, random: () => 0.5, sleep: () => new Promise((resolve) => (release = resolve)) });
    const first = http.request(GET, EXPECT);
    await tick();
    await http.request({ ...GET, url: 'other' }, EXPECT);
    release();
    await first;
    expect(sent.map((r) => r.url)).toEqual([GET.url, 'other', GET.url]);
  });

  test('once the password is refused, nothing more is sent', async () => {
    const { send, waiting } = held();
    const http = client(send);
    const requests = Array.from({ length: 10 }, () => failure(http.request(GET, EXPECT)));
    await tick();
    waiting[0]?.(reply(401));
    await tick();
    for (const go of waiting.slice(1)) go(reply(503));
    expect((await Promise.all(requests)).map((e) => e.code)).toEqual(Array(10).fill('sign-in'));
    expect(await failure(http.request(GET, EXPECT))).toMatchObject({ code: 'sign-in' });
    expect(sent).toHaveLength(4);
  });
});

test('what was done before the password was refused still counts', async () => {
  const { send, waiting } = held();
  const http = client(send);
  const [refused, done] = [failure(http.request(GET, EXPECT)), http.request(GET, EXPECT)];
  await tick();
  waiting[0]?.(reply(401));
  await tick();
  waiting[1]?.(reply(200));
  expect((await refused).code).toBe('sign-in');
  expect((await done).status).toBe(200);
});

test('errors say what the server said, and never the password', async () => {
  const body = '<?xml version="1.0"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:message>&quot;?&quot; is not allowed inside a file name</s:message></d:error>';
  const error = await failure(client(scripted(reply(403, {}, body))).request(GET, EXPECT));
  expect(error.message).toBe('Could not read n.md: "?" is not allowed inside a file name');
  for (const replies of [[reply(401)], [reply(500)], [null]]) {
    sent = [];
    const e = await failure(client(scripted(...replies)).request(GET, EXPECT));
    const everything = `${String(e)} ${JSON.stringify(e)} ${e.stack} ${String(e.cause)}`;
    expect(everything).not.toMatch(/c2VjcmV0|files\/ada/);
  }
});
