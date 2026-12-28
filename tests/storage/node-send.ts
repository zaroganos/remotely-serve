import type { Send } from '../../src/http/types.ts';

export const nodeSend: Send = async ({ method, url, headers, body }) => {
  const reply = await fetch(url, { method, headers, ...(body === undefined ? {} : { body: body as BodyInit }) });
  return { status: reply.status, headers: Object.fromEntries(reply.headers), bytes: new Uint8Array(await reply.arrayBuffer()) };
};
