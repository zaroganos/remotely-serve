import { SyncError, type SyncErrorCode } from '../core/errors.ts';
import type { HttpRequest, HttpResponse, Send } from './types.ts';

export interface HttpOptions {
  send: Send;
  /** How many requests may be under way. */
  atOnce?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Rings after `ms`, unless cancelled. */
  timer?: (ms: number, ring: () => void) => () => void;
  random?: () => number;
  now?: () => number;
}

export interface Expectation {
  /** Statuses to return. Any other becomes a `SyncError`. */
  ok: number[];
  /** Completes "Could not …" in error messages. */
  doing: string;
  key?: string;
  /** How long the server may take to answer, in ms, not counting the time to transfer the content. */
  patience?: number;
  /** How many bytes the reply will bring, if it may be many. */
  size?: number;
}

const RETRY_WAITS = [1000, 2000, 4000, 8000];
/** If the server asks for a longer wait than this, the next sync tries again instead. */
const LONGEST_WAIT = 60_000;
const SUCCESSES_TO_SPEED_UP = 20;
/** The slowest line on which a file still arrives, in bytes per second. */
const SLOWEST = 50_000;
/** What took longer than this isn't tried again in the same sync. Nothing can be aborted, so tries would compete. */
const ONE_TRY_ONLY = 60_000;
/** After this many failed tries in a row, whatever they were for, the server is left alone for a minute. */
const FAILURES_TO_STOP = 15;
const REST = 60_000;

interface Problem {
  code: SyncErrorCode;
  says: string;
  /** Whether trying again may help. */
  passing: boolean;
}

/** Sends requests: a few at once, again when that may help, and with failures turned into named errors. */
export class HttpClient {
  readonly #send: Send;
  readonly #most: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #timer: (ms: number, ring: () => void) => () => void;
  readonly #random: () => number;
  readonly #now: () => number;
  readonly #waiting: (() => void)[] = [];
  #limit: number;
  #underWay = 0;
  #successes = 0;
  /** Once the server has refused the password, more tries could get this address blocked. Signing in again takes a new client. */
  #signedOut = false;
  /** The server asked for a short wait. It holds for every request. */
  #pausedUntil = 0;
  /** Until then, requests fail without being sent. */
  #closed: { until: number; because: Problem } | null = null;
  #failures = 0;

  constructor({ send, atOnce = 4, sleep, timer, random, now }: HttpOptions) {
    this.#send = send;
    this.#most = atOnce;
    this.#limit = atOnce;
    this.#sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#timer =
      timer ??
      ((ms, ring) => {
        const id = setTimeout(ring, ms);
        return () => clearTimeout(id);
      });
    this.#random = random ?? Math.random;
    this.#now = now ?? Date.now;
  }

  /**
   * A request without a reply may still be carried out by the server, even after the next try. So every request that
   * changes something must be conditional.
   */
  async request(request: HttpRequest, { ok, doing, key, patience = 30_000, size = 0 }: Expectation): Promise<HttpResponse> {
    // The reply only comes when it is complete, so the time has to cover the transfer.
    const time = patience + Math.ceil(((request.body?.length ?? 0) + size) / SLOWEST) * 1000;
    const fail = ({ code, says }: Problem): never => {
      throw new SyncError(code, `Could not ${doing}: ${says}`, key);
    };
    for (let attempt = 0; ; attempt++) {
      const result = await this.#oneTurn(request, time);
      const response = typeof result === 'string' ? null : result;
      if (response && ok.includes(response.status)) return response;
      if (this.#signedOut) return fail({ code: 'sign-in', says: 'the server no longer accepts this sign-in', passing: false });
      if (this.#closed && result === 'not sent') return fail(this.#closed.because);
      if (result === 'timeout' && time > ONE_TRY_ONLY) return fail({ code: 'stuck', says: 'it took too long', passing: false });

      const problem = problemOf(response);
      if (problem.code === 'unavailable') this.#close(REST, problem);
      const asked = waitAsked(response, this.#now());
      if (asked !== null && asked > LONGEST_WAIT) {
        const says = `the server asks to wait ${Math.ceil(asked / 60_000)} minutes`;
        this.#close(asked, { code: 'unavailable', says, passing: false });
        return fail({ code: 'unavailable', says, passing: false });
      }
      if (!problem.passing) return fail(problem);
      // 423 is about one file only.
      if (response?.status !== 423 && ++this.#failures >= FAILURES_TO_STOP) this.#close(REST, response ? { ...problem, code: 'unavailable' } : problem);
      if (attempt >= RETRY_WAITS.length) return fail(problem);
      if (asked !== null) this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + asked);
      else await this.#sleep((RETRY_WAITS[attempt] ?? 0) * (0.5 + this.#random()));
    }
  }

  #close(ms: number, because: Problem): void {
    this.#closed = { until: this.#now() + ms, because };
  }

  /** Waits for a place and sends the request once. `null` means that it failed without a reply. */
  async #oneTurn(request: HttpRequest, time: number): Promise<HttpResponse | 'timeout' | 'not sent' | null> {
    if (this.#underWay >= this.#limit) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#underWay++;
    try {
      const pause = this.#pausedUntil - this.#now();
      if (pause > 0) await this.#sleep(pause);
      if (this.#closed && this.#now() >= this.#closed.until) this.#closed = null;
      if (this.#signedOut || this.#closed) return 'not sent';
      const response = await this.#sendInTime(request, time);
      this.#learnFrom(response);
      return response;
    } finally {
      this.#underWay--;
      while (this.#underWay < this.#limit && this.#waiting.length) {
        this.#underWay++;
        this.#waiting.shift()?.();
      }
    }
  }

  #sendInTime(request: HttpRequest, time: number): Promise<HttpResponse | 'timeout' | null> {
    return new Promise((resolve) => {
      const cancel = this.#timer(time, () => resolve('timeout'));
      this.#send(request)
        .then(resolve, () => resolve(null))
        .finally(cancel);
    });
  }

  #learnFrom(response: HttpResponse | 'timeout' | null): void {
    if (response === null) return;
    if (response !== 'timeout' && response.status < 500 && response.status !== 429) this.#failures = 0;
    const status = response === 'timeout' ? 503 : response.status;
    if (status === 401) this.#signedOut = true;
    if (status === 429 || status === 503) {
      this.#limit = Math.max(1, Math.floor(this.#limit / 2));
      this.#successes = 0;
    } else if (status < 400 && ++this.#successes >= SUCCESSES_TO_SPEED_UP) {
      this.#limit = Math.min(this.#most, this.#limit + 1);
      this.#successes = 0;
    }
  }
}

function problemOf(response: HttpResponse | null): Problem {
  if (!response) return { code: 'offline', says: 'no reply from the server', passing: true };
  const { status, headers } = response;
  const problem = (code: SyncErrorCode, says: string, passing = false): Problem => ({ code, says: messageIn(response) ?? says, passing });
  if (headers['x-nextcloud-maintenance-mode'] === '1') return { code: 'unavailable', says: 'the server is in maintenance mode', passing: false };
  switch (status) {
    case 403:
    case 415:
      // Without Nextcloud's own words it may be the page of a network that blocks things, and pass.
      return problem(messageIn(response) === null ? 'server' : 'refused', `the server does not allow it (${status})`);
    case 404:
    case 409:
      return problem('not-found', 'it is not on the server');
    case 412:
      return problem('changed', 'it has changed on the server');
    case 413:
    case 507:
      return problem('no-space', 'there is no room for it on the server');
    case 423:
    case 429:
      return problem('busy', 'the server is busy', true);
    case 500:
    case 502:
    case 503:
    case 504:
      return problem('server', `the server has a problem (${status})`, true);
    default:
      return problem('server', `the server gave an unexpected answer (${status})`);
  }
}

/** Nextcloud's own explanation, if there is one. */
function messageIn({ bytes }: HttpResponse): string | null {
  if (bytes.length > 100_000) return null;
  const message = /<s:message>([^<]+)<\/s:message>/.exec(new TextDecoder().decode(bytes))?.[1]?.trim();
  if (!message) return null;
  const named: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', '#039': "'", '#39': "'" };
  return message.replace(/&(quot|apos|lt|gt|#0?39);/g, (_, name: string) => named[name] ?? '').replaceAll('&amp;', '&');
}

function waitAsked(response: HttpResponse | null, now: number): number | null {
  const asked = response?.headers['retry-after'];
  if (!asked) return null;
  const ms = /^\d+$/.test(asked) ? Number(asked) * 1000 : Date.parse(asked) - now;
  return Number.isNaN(ms) ? null : Math.max(0, ms);
}
