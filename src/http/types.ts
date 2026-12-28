export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** May be a view into a much larger buffer. */
  body?: Uint8Array | string;
}

export interface HttpResponse {
  status: number;
  /** Names in lower case. */
  headers: Record<string, string>;
  bytes: Uint8Array;
}

/** Sends one request. Rejects only if no reply came. The one thing that differs between Obsidian and the tests. */
export type Send = (request: HttpRequest) => Promise<HttpResponse>;
