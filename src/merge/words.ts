import { diff3Merge } from 'node-diff3';
import { contains } from './contains.ts';

const TOKENS = /\s+|[\p{L}\p{M}\p{N}_]+|[^\s\p{L}\p{M}\p{N}_]/gu;

/** Merges two edits of one line word by word. `null` means both changed the same words. */
export function mergeWords(base: string, local: string, remote: string): string | null {
  const split = (line: string): string[] => line.match(TOKENS) ?? [];
  const merged: string[][] = [];
  for (const { ok, conflict } of diff3Merge(split(local), split(base), split(remote), { excludeFalseConflicts: true })) {
    if (ok) merged.push(ok);
    else if (contains(conflict.b, conflict.a, 'exact')) merged.push(conflict.b);
    else if (contains(conflict.a, conflict.b, 'exact')) merged.push(conflict.a);
    else return null;
  }
  return merged.flat().join('');
}
