import { afterAll } from 'vitest';
import { HttpClient } from '../../src/http/client.ts';
import { MemoryFolders } from '../../src/nextcloud/listing.ts';
import { NextcloudStorage, type NextcloudOptions } from '../../src/nextcloud/storage.ts';
import '../storage/dom.ts';
import { nodeSend } from '../storage/node-send.ts';
import { readTestServer, testFolder, type TestServer } from './harness.ts';

export const server = readTestServer();
if (!server) console.warn('No test server is set up, so these tests are skipped. See tests/server/harness.ts.');

/** Everything happens in here. */
export const run = testFolder();
/** One for all, so the server never gets more than four requests at once. */
export const http = new HttpClient({ send: nodeSend });
let places = 0;

/** A storage on a folder of its own inside this run's folder. */
export function newFolder(): string {
  return `${run}/${++places}`;
}
export function connect({ url, user, password }: TestServer, folder: string, options: Partial<NextcloudOptions> = {}): NextcloudStorage {
  return new NextcloudStorage({ url, user, password, folder, http, folders: new MemoryFolders(), ...options });
}

/** Removes this run's folder, and empties the test account's trash. */
export async function cleanUp({ url, user, password }: TestServer): Promise<void> {
  const headers = { authorization: `Basic ${btoa(`${user}:${password}`)}` };
  const dav = `${url}/remote.php/dav`;
  await http.request({ method: 'DELETE', url: `${dav}/files/${user}/${run}`, headers }, { ok: [204, 404], doing: 'remove the test folder' });
  await http.request({ method: 'DELETE', url: `${dav}/trashbin/${user}/trash`, headers }, { ok: [204, 404], doing: "empty the test account's trash" });
}

if (server) {
  afterAll(() => cleanUp(server));
}
