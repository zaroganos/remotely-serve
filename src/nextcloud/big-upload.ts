import type { HttpResponse } from '../http/types.ts';

/** Nextcloud takes pieces of 5 MB and up, and at most 10,000 of them. */
export const PIECE_SIZE = 10_000_000;

export interface BigUpload {
  bytes: Uint8Array;
  pieceSize: number;
  /** The address of the file itself. */
  destination: string;
  /** Replace the file only if it still has this ETag. `null`: only if there is none. */
  ifMatch: string | null;
  /** The file's time and checksum. */
  headers: Record<string, string>;
  /** The address of this upload's own folder, or of something in it. */
  address: (name?: string) => string;
  send: (method: string, url: string, headers: Record<string, string>, body?: Uint8Array) => Promise<HttpResponse>;
  /** Runs a step, making the folders above the file if the server misses them. */
  inFolders: (work: () => Promise<HttpResponse>) => Promise<HttpResponse>;
}

/** Uploads a file in pieces, which the server then puts together in one step. Until that step, nothing is visible. */
export async function uploadInPieces({ bytes, pieceSize, destination, ifMatch, headers, address, send, inFolders }: BigUpload): Promise<HttpResponse> {
  const about = { destination, 'oc-total-length': String(bytes.length) };
  try {
    await send('MKCOL', address(), about);
    for (let start = 0, n = 1; start < bytes.length; start += pieceSize, n++) {
      const piece = bytes.subarray(start, start + pieceSize);
      await inFolders(() => send('PUT', address(String(n).padStart(5, '0')), about, piece));
    }
    // `If-Match` would be about the upload, so the file that is replaced has to be named.
    const condition: Record<string, string> = ifMatch === null ? { overwrite: 'F' } : { if: `<${destination}> ([${ifMatch}])` };
    return await inFolders(() => send('MOVE', address('.file'), { ...about, ...headers, ...condition }));
  } catch (error) {
    // The server would remove it too, but only after a day.
    await send('DELETE', address(), {}).catch(() => {});
    throw error;
  }
}
