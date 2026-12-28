import type { FakeDevice } from '../sim/fake-device.ts';
import type { Faults, FakeServer } from '../sim/fake-server.ts';
import type { Options } from '../sim/history.ts';
import { HttpClient } from '../../src/http/client.ts';
import type { Send } from '../../src/http/types.ts';
import { MemoryFolders } from '../../src/nextcloud/listing.ts';
import { NextcloudStorage } from '../../src/nextcloud/storage.ts';
import './dom.ts';
import { nodeSend } from './node-send.ts';
import { PretendNextcloud } from './pretend-nextcloud.ts';

/** Once a request fails, the connection is gone for the rest of the sync. A lost reply is lost once. */
function withFaults({ failBefore, loseReplyAfter }: Faults): Send {
  let n = 0;
  let gone = false;
  return async (request) => {
    n++;
    gone ||= failBefore?.(n, request.method) ?? false;
    if (gone) throw new Error('offline');
    const reply = await nodeSend(request);
    if (loseReplyAfter?.(n, request.method)) throw new Error('reply lost');
    return reply;
  };
}

/** Runs something with devices that reach the server through HTTP and `NextcloudStorage`. */
export async function overHttp<T>(server: FakeServer, work: (options: Options) => Promise<T>): Promise<T> {
  const cloud = await PretendNextcloud.start(server);
  const folders = new Map<FakeDevice, MemoryFolders>();
  const connect = (device: FakeDevice, faults: Faults): NextcloudStorage => {
    if (!folders.has(device)) folders.set(device, new MemoryFolders());
    return new NextcloudStorage({
      url: cloud.url,
      user: cloud.user,
      password: cloud.password,
      folder: cloud.folder,
      folders: folders.get(device) as MemoryFolders,
      http: new HttpClient({ send: withFaults(faults), sleep: async () => {} }),
    });
  };
  try {
    return await work({ server, connect });
  } finally {
    await cloud.stop();
  }
}
