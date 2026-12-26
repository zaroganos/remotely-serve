const EMPTY = /^\s*(?:(?:[-*+]|\d+[.)])(?: \[ \])?|#{1,6}|>)\s*$/;
const TASK = /^(\s*(?:[-*+]|\d+[.)]) )\[(.)\](.*)$/s;

/**
 * Whether every item of `other` appears in `fuller`, in the same order.
 *
 * `exact` accepts only identical items. `fillable` is for two versions with no common ancestor. It also accepts a task
 * that `fuller` has ticked, an empty bullet, checkbox or heading that `fuller` has filled in, and ignores blank lines.
 */
export function contains(fuller: string[], other: string[], mode: 'exact' | 'fillable'): boolean {
  let next = 0;
  for (const item of other) {
    if (mode === 'fillable' && item.trim() === '') continue;
    while (next < fuller.length && !covers(fuller[next] ?? '', item, mode)) next++;
    if (next === fuller.length) return false;
    next++;
  }
  return true;
}

function covers(full: string, item: string, mode: 'exact' | 'fillable'): boolean {
  if (full === item) return true;
  if (mode === 'exact') return false;
  if (EMPTY.test(item)) {
    const start = item.trimEnd();
    return [full, untick(full)].some((f) => f.trimEnd() === start || f.startsWith(`${start} `));
  }
  return isUnticked(item) && untick(full) === item;
}

const isUnticked = (line: string): boolean => TASK.exec(line)?.[2] === ' ';
const untick = (line: string): string => line.replace(TASK, '$1[ ]$3');
