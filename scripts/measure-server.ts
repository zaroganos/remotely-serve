/**
 * Measures how fast a sync is against the real test server: requests and seconds.
 *
 *   node scripts/measure-server.ts [files]
 *
 * Uploads 220 notes, has the server copy them until there are [files] (7,300 by default), and measures from there. Takes
 * a few minutes, most of them for the copying.
 *
 * Uses the test account from tests/server/harness.ts, in a folder of its own, and removes it at the end.
 */
import { HttpClient } from '../src/http/client.ts';
import type { Send } from '../src/http/types.ts';
import { MemoryFolders } from '../src/nextcloud/listing.ts';
import { NextcloudStorage } from '../src/nextcloud/storage.ts';
import { cleanUp, readTestServer, testFolder } from '../tests/server/harness.ts';
import { FakeDevice } from '../tests/sim/fake-device.ts';
import '../tests/storage/dom.ts';
import { nodeSend } from '../tests/storage/node-send.ts';

const FILES = Number(process.argv[2] ?? 7300);
const UPLOADS = 220;
const PER_FOLDER = 11;
/** A new device downloads only this many, to spare the server. The rate is what counts. */
const DOWNLOADS = 200;

const server = readTestServer();
if (!server) throw new Error('No test server is set up. See tests/server/harness.ts.');
const { url, user, password } = server;

let requests = 0;
let received = 0;
let refusals: number[] = [];
const send: Send = async (request) => {
  requests++;
  const reply = await nodeSend(request);
  if (reply.status >= 400) refusals.push(reply.status);
  received += reply.bytes.length;
  return reply;
};
const http = new HttpClient({ send });
const run = testFolder();
const connect = (takesPart?: (key: string) => boolean): NextcloudStorage =>
  new NextcloudStorage({ url, user, password, folder: run, http, folders: new MemoryFolders(), ...(takesPart ? { takesPart } : {}) });

async function measure<T>(what: string, work: () => Promise<T>): Promise<T> {
  [requests, received, refusals] = [0, 0, []];
  const start = performance.now();
  const result = await work();
  const seconds = (performance.now() - start) / 1000;
  console.log(`${what.padEnd(44)} ${String(requests).padStart(5)} requests ${seconds.toFixed(2).padStart(7)} s  ${(received / 1e6).toFixed(1).padStart(5)} MB received${refusals.length ? `  refused: ${[...new Set(refusals)].map((s) => `${refusals.filter((r) => r === s).length} x ${s}`).join(', ')}` : ''}`);
  return result;
}

const sync = async (device: FakeDevice, storage: NextcloudStorage): Promise<string> => {
  const report = await device.sync(storage);
  if (report.errors.length) throw report.errors[0];
  return report.outcome;
};
const keyOf = (i: number): string => {
  const folder = Math.floor(i / PER_FOLDER);
  return `notes/area ${folder % 4}/topic ${folder}/note ${i}.md`;
};

try {
  const device = new FakeDevice('Laptop');
  for (let i = 0; i < UPLOADS; i++) device.create(keyOf(i), `# Note ${i}\n${'Some invented words. '.repeat(80)}`);
  // The copies are only there to be listed.
  const storage = connect((key) => !key.startsWith('copies/'));
  await measure(`upload ${UPLOADS} notes`, () => sync(device, storage));

  const headers = { authorization: `Basic ${btoa(`${user}:${password}`)}`, overwrite: 'F' };
  const files = `${url}/remote.php/dav/files/${user}/${run}`;
  const copies = Math.ceil(FILES / UPLOADS) - 1;
  await measure(`the server copies them ${copies} times`, async () => {
    await http.request({ method: 'MKCOL', url: `${files}/copies`, headers }, { ok: [201], doing: 'make a folder' });
    for (let i = 0; i < copies; i++) {
      await http.request({ method: 'COPY', url: `${files}/notes`, headers: { ...headers, destination: `${files}/copies/${i}` } }, { ok: [201], doing: 'copy' });
    }
  });
  await sync(device, storage);
  for (let i = 0; i < 2; i++) await measure('nothing changed', () => sync(device, storage));
  device.type(keyOf(0), (text) => `${text}\nOne more line.`);
  await measure('one edited note', () => sync(device, storage));
  await measure('the check after it', () => sync(device, storage));
  for (let i = 0; i < 50; i++) device.type(keyOf(i * 4), (text) => `${text}\nAnother line.`);
  await measure('50 edited notes', () => sync(device, storage));

  await measure('list everything, in one request', () => connect().list());
  const opening = new NextcloudStorage({
    url, user, password, folder: run, folders: new MemoryFolders(),
    http: new HttpClient({ send: async (request) => (request.headers['depth'] === 'infinity' ? { status: 403, headers: {}, bytes: new Uint8Array() } : send(request)) }),
  });
  await measure('list everything, folder by folder', () => opening.list());

  const some = new Set(Array.from({ length: DOWNLOADS }, (_, i) => keyOf(i)));
  const fresh = new FakeDevice('Phone');
  await measure(`a new device downloads ${DOWNLOADS} notes`, () => sync(fresh, connect((key) => !key.startsWith('copies') && (!key.endsWith('.md') || some.has(key)))));
  if (fresh.files.size !== DOWNLOADS) throw new Error(`Only ${fresh.files.size} notes arrived`);
} finally {
  await cleanUp(server, run, http);
}
