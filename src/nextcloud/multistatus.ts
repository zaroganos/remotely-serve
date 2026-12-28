import { SyncError } from '../core/errors.ts';

const DAV = 'DAV:';
const OC = 'http://owncloud.org/ns';

/** One file or folder in a reply to `PROPFIND`. */
export interface Item {
  href: string;
  folder: boolean;
  etag: string;
  id: string;
  size: number;
  mtime: number;
  /** What the uploading device sent as `OC-Checksum`. Empty if the file was changed without one since. */
  checksum: string;
  restoreMark: string;
}

/** `oc:id` is what replies carry as `OC-FileId`. `oc:fileid` is a different number. */
export const PROPFIND_BODY = `<?xml version="1.0"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="${OC}"><d:prop><d:getetag/><d:getlastmodified/><d:getcontentlength/><d:resourcetype/><oc:id/><oc:checksums/><oc:data-fingerprint/></d:prop></d:propfind>`;

/** Reads a complete reply. Anything less is an error: a file missing from a listing would look deleted. */
export function parseMultistatus(text: string): Item[] {
  const root = parse(text);
  if (!root || root.localName !== 'multistatus' || root.namespaceURI !== DAV || !/<\/([\w.-]+:)?multistatus\s*>\s*$/.test(text)) {
    throw incomplete();
  }
  return Array.from(root.getElementsByTagNameNS(DAV, 'response'), readItem);
}

const incomplete = (): SyncError => new SyncError('server', 'The server sent an incomplete listing');

function parse(text: string): Element | null {
  try {
    const document = new DOMParser().parseFromString(text, 'text/xml');
    // Browsers report a syntax error as an element, other parsers throw.
    return document.getElementsByTagName('parsererror').length ? null : document.documentElement;
  } catch {
    return null;
  }
}

function readItem(response: Element): Item {
  const text = (namespace: string, name: string): string => response.getElementsByTagNameNS(namespace, name)[0]?.textContent?.trim() ?? '';
  const item: Item = {
    href: text(DAV, 'href'),
    folder: response.getElementsByTagNameNS(DAV, 'collection').length > 0,
    etag: text(DAV, 'getetag'),
    id: text(OC, 'id'),
    size: Number(text(DAV, 'getcontentlength')),
    mtime: Date.parse(text(DAV, 'getlastmodified')) || 0,
    checksum: text(OC, 'checksum'),
    restoreMark: text(OC, 'data-fingerprint'),
  };
  if (!item.href || !item.etag || !item.id) throw incomplete();
  return item;
}
