export function normalizeKey(path: string): string {
  return path.replace(/^\/+/, '').normalize('NFC');
}

export function isMergeable(key: string): boolean {
  return /\.(md|txt)$/i.test(key);
}

const two = (n: number): string => String(n).padStart(2, '0');

/** The name for a saved copy of `key`, stamped with that copy's own modified time. */
export function conflictName(key: string, mtime: number): string {
  const slash = key.lastIndexOf('/') + 1;
  const dot = key.lastIndexOf('.');
  const end = dot > slash ? dot : key.length;
  const d = new Date(mtime);
  const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}`;
  return `${key.slice(0, end)} (conflict ${stamp})${key.slice(end)}`;
}
