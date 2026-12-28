import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HttpClient } from '../../src/http/client.ts';

export interface TestServer {
  url: string;
  user: string;
  password: string;
}

const DEFAULT_PATH = join(homedir(), '.config/remotely-serve/test-server.json');
const ACCOUNT = 'remotely-serve-test';

/** The real server to test on, or `null` if none is set up. Refuses every account that wasn't made for these tests. */
export function readTestServer(path = DEFAULT_PATH): TestServer | null {
  if (!existsSync(path)) return null;
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${path} must be readable by you only (chmod 600)`);
  const { url, user, password } = JSON.parse(readFileSync(path, 'utf8')) as TestServer;
  if (!user?.startsWith(ACCOUNT)) throw new Error(`The account in ${path} must start with "${ACCOUNT}"`);
  if (!url || !password) throw new Error(`${path} needs url, user and password`);
  return { url, user, password };
}

/** A new folder for one run. Nothing outside it is touched. */
export const testFolder = (): string => `rs-test-${randomBytes(6).toString('hex')}`;

/** Removes a run's folder, and empties the test account's trash. */
export async function cleanUp({ url, user, password }: TestServer, run: string, http: HttpClient): Promise<void> {
  if (!/^rs-test-[0-9a-f]{12}$/.test(run)) throw new Error(`${run} is not a test folder`);
  const headers = { authorization: `Basic ${btoa(`${user}:${password}`)}` };
  const dav = `${url}/remote.php/dav`;
  await http.request({ method: 'DELETE', url: `${dav}/files/${user}/${run}`, headers }, { ok: [204, 404], doing: 'remove the test folder' });
  await http.request({ method: 'DELETE', url: `${dav}/trashbin/${user}/trash`, headers }, { ok: [204, 404], doing: "empty the test account's trash" });
}
