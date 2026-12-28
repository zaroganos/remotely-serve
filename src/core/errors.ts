export type SyncErrorCode =
  | 'changed'
  | 'not-found'
  | 'sign-in'
  /** The server won't take this file: its name, a virus scan, or no permission. */
  | 'refused'
  /** The account is full, or the file is too big for the server. */
  | 'no-space'
  | 'busy'
  | 'offline'
  | 'server'
  | 'unknown';

export class SyncError extends Error {
  readonly code: SyncErrorCode;
  readonly key: string | undefined;

  constructor(code: SyncErrorCode, message: string, key?: string) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.key = key;
  }
}
