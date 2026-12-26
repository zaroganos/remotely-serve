export type SyncErrorCode = 'changed' | 'not-found' | 'sign-in' | 'busy' | 'offline' | 'server' | 'unknown';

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
