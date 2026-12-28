import { DOMParser as XmlDomParser } from '@xmldom/xmldom';

/** Obsidian has a `DOMParser`, and Node doesn't. This one throws on bad input, and would also print it. */
class DOMParser extends XmlDomParser {
  constructor() {
    super({ onError: () => {} });
  }
}
if (!('DOMParser' in globalThis)) Object.assign(globalThis, { DOMParser });
