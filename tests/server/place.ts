import { afterAll } from 'vitest';
import { HttpClient } from '../../src/http/client.ts';
import { MemoryFolders } from '../../src/nextcloud/listing.ts';
import { NextcloudStorage, type NextcloudOptions } from '../../src/nextcloud/storage.ts';
import '../storage/dom.ts';
import { nodeSend } from '../storage/node-send.ts';
import { cleanUp, readTestServer, testFolder, type TestServer } from './harness.ts';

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

if (server) {
  afterAll(() => cleanUp(server, run, http));
}
