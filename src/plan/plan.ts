import type { FileRecord, LocalEntry, RemoteEntry, Rename } from '../core/types.ts';

export type Action =
  /** `ifMatch: null` means the file must not exist on the server yet. */
  | { do: 'upload'; key: string; ifMatch: string | null }
  /** `bringBack`: the person asked for a file they had deleted. */
  | { do: 'download'; key: string; expectHash: string | null; bringBack?: true }
  /** Both sides have their own version. */
  | { do: 'reconcile'; key: string }
  | { do: 'delete-remote'; key: string; ifMatch: string }
  | { do: 'delete-local'; key: string; expectHash: string }
  | { do: 'move-remote'; from: string; to: string; ifMatch: string }
  | { do: 'move-local'; from: string; to: string }
  /** Both sides have moved already; only the record is behind. */
  | { do: 'rekey'; from: string; to: string }
  | { do: 'forget'; key: string };

export interface Notice {
  key: string;
  about: 'edit-beat-delete' | 'case-clash' | 'file-folder-clash';
}

export interface PlanInput {
  local: LocalEntry[];
  remote: RemoteEntry[];
  records: FileRecord[];
  /** Renames made on this device since the last sync, oldest first. */
  renames: Rename[];
  /** Whether this device's disk treats `Note.md` and `note.md` as one file. */
  caseInsensitive: boolean;
}

export interface Plan {
  actions: Action[];
  notices: Notice[];
  /** Some files must wait until these actions are done, so plan again afterwards. */
  deferred?: true;
}

type Move = Extract<Action, { do: 'move-remote' | 'move-local' | 'rekey' }>;
type FileAction = Exclude<Action, Move>;

/** Decides what a sync has to do. The files are only looked at through what is passed in. */
export function makePlan(input: PlanInput): Plan {
  const local = byKey(input.local);
  const remote = byKey(input.remote);
  const records = byKey(input.records);

  const moves = settleMoves(local, remote, records, input.renames);
  const keys = [...new Set([...local.keys(), ...remote.keys(), ...records.keys()])].sort();
  const notices: Notice[] = [];
  const actions: FileAction[] = [];
  for (const key of keys) {
    const action = decide(key, local.get(key), remote.get(key), records.get(key));
    if (action) actions.push(action);
    if (action && beatDelete(action, records.has(key))) notices.push({ key, about: 'edit-beat-delete' });
  }
  return holdClashes({ moves, actions, notices }, [...new Set([...local.keys(), ...remote.keys()])].sort(), input.caseInsensitive);
}

const byKey = <T extends { key: string }>(items: T[]): Map<string, T> => new Map(items.map((item) => [item.key, item]));

function decide(key: string, here?: LocalEntry, there?: RemoteEntry, record?: FileRecord): FileAction | null {
  if (!record) {
    if (here && there) return { do: 'reconcile', key };
    return here ? { do: 'upload', key, ifMatch: null } : { do: 'download', key, expectHash: null };
  }
  const editedHere = here !== undefined && here.hash !== record.hash;
  const editedThere = there !== undefined && there.etag !== record.etag;
  if (here && there) {
    if (editedHere && editedThere) return { do: 'reconcile', key };
    if (editedHere) return { do: 'upload', key, ifMatch: there.etag };
    return editedThere ? { do: 'download', key, expectHash: here.hash } : null;
  }
  if (there) return editedThere ? { do: 'download', key, expectHash: null } : { do: 'delete-remote', key, ifMatch: there.etag };
  if (here) return editedHere ? { do: 'upload', key, ifMatch: null } : { do: 'delete-local', key, expectHash: here.hash };
  return { do: 'forget', key };
}

/** A recorded file that is being brought back because one side edited it while the other deleted it. */
const beatDelete = (action: FileAction, recorded: boolean): boolean =>
  recorded && ((action.do === 'upload' && action.ifMatch === null) || (action.do === 'download' && action.expectHash === null));

/** Finds renames, and updates the three maps as if they had been carried out. */
function settleMoves(
  local: Map<string, LocalEntry>,
  remote: Map<string, RemoteEntry>,
  records: Map<string, FileRecord>,
  renames: Rename[],
): Move[] {
  const moves: Move[] = [];
  const whereIs = new Map([...remote.values()].map((entry) => [entry.fileId, entry.key]));

  const followHere = (chain: RenameChain): boolean => {
    const { from, to } = chain;
    const record = records.get(from);
    if (!record) return false;
    const at = whereIs.get(record.fileId);
    if (at !== undefined && at !== from && chain.names.has(at) && !records.has(at)) {
      // The server did an earlier rename, but its reply was lost.
      moves.push({ do: 'rekey', from, to: at });
      rekey(records, from, at);
      chain.from = at;
      return true;
    }
    const there = remote.get(from);
    if (chain.ended || to === from || records.has(to) || !local.has(to)) return false;
    if (!there || at !== from || remote.has(to)) return false;
    moves.push({ do: 'move-remote', from, to, ifMatch: there.etag });
    rekey(remote, from, to);
    whereIs.set(record.fileId, to);
    rekey(records, from, to);
    return true;
  };
  const followThere = (from: string, record: FileRecord): boolean => {
    const to = whereIs.get(record.fileId);
    if (to === undefined || to === from) return false;
    if (records.has(to)) return false;
    if (local.has(from) && !local.has(to)) {
      moves.push({ do: 'move-local', from, to });
      rekey(local, from, to);
    } else if (!local.has(from) && local.get(to)?.hash === record.hash) moves.push({ do: 'rekey', from, to });
    else return false;
    rekey(records, from, to);
    return true;
  };

  // One rename can make room for another, so keep going until nothing more can move.
  const chains = followRenames(renames);
  while (chains.some(followHere));
  while ([...records].some(([from, record]) => followThere(from, record)));
  return moves;
}

interface RenameChain {
  /** The file's name at the last sync. */
  from: string;
  to: string;
  /** Every name it has had since. */
  names: Set<string>;
  /** Another file has taken its last name since, so it is gone. */
  ended: boolean;
}

/** Follows each renamed file through all its names. */
function followRenames(renames: Rename[]): RenameChain[] {
  const chains: RenameChain[] = [];
  const current = new Map<string, RenameChain>();
  for (const { from, to } of renames) {
    let chain = current.get(from);
    if (!chain) chains.push((chain = { from, to, names: new Set(), ended: false }));
    current.delete(from);
    const previous = current.get(to);
    if (previous) previous.ended = true;
    chain.to = to;
    chain.names.add(to);
    current.set(to, chain);
  }
  return chains;
}

/** Splits renames into those of a file that was called one of `names` at the last sync, and the rest. */
export function splitRenames(renames: Rename[], names: { has(name: string): boolean }): { of: Rename[]; others: Rename[] } {
  const wasCalled = new Map<string, string>();
  const of: Rename[] = [];
  const others: Rename[] = [];
  for (const rename of renames) {
    const original = wasCalled.get(rename.from) ?? rename.from;
    wasCalled.delete(rename.from);
    wasCalled.set(rename.to, original);
    (names.has(original) ? of : others).push(rename);
  }
  return { of, others };
}

function rekey<T extends { key: string }>(map: Map<string, T>, from: string, to: string): void {
  const item = map.get(from);
  if (!item) return;
  map.delete(from);
  map.set(to, { ...item, key: to });
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const isRemoval = (action: Action): boolean => action.do === 'delete-local' || action.do === 'delete-remote' || action.do === 'forget';

/**
 * Holds files whose names can't exist side by side. If one of them is being removed, that happens now and the others
 * wait for the next round. Otherwise a person has to rename one.
 */
function holdClashes(
  { moves, actions, notices }: { moves: Move[]; actions: FileAction[]; notices: Notice[] },
  keys: string[],
  caseInsensitive: boolean,
): Plan {
  const removals = new Set(actions.filter(isRemoval).map((a) => (a as FileAction).key));
  const held = new Set<string>();
  const clashes: Notice[] = [];
  let deferred = false;
  for (const { group, about } of clashingNames(keys, caseInsensitive)) {
    for (const key of group) held.add(key);
    if (group.some((key) => removals.has(key))) deferred = true;
    else clashes.push(...group.map((key): Notice => ({ key, about })));
  }
  for (let size = -1; size !== held.size; ) {
    size = held.size;
    for (const { from, to } of moves) if (held.has(from) || held.has(to)) held.add(from).add(to);
  }

  const kept = actions.filter((a) => !held.has(a.key) || isRemoval(a));
  return {
    actions: [...moves.filter((m) => !held.has(m.to)), ...kept.filter((a) => !isRemoval(a)), ...kept.filter(isRemoval)],
    notices: [...notices.filter((n) => !held.has(n.key)), ...clashes],
    ...(deferred ? { deferred: true as const } : {}),
  };
}

function clashingNames(keys: string[], caseInsensitive: boolean): { group: string[]; about: Notice['about'] }[] {
  const found: { group: string[]; about: Notice['about'] }[] = [];
  const fold = (key: string): string => (caseInsensitive ? key.toLowerCase() : key);
  const byName = new Map<string, string[]>();
  for (const key of keys) byName.set(fold(key), [...(byName.get(fold(key)) ?? []), key]);
  for (const group of byName.values()) if (group.length > 1) found.push({ group, about: 'case-clash' });

  const insideFile = new Map<string, string[]>();
  for (const key of keys) {
    for (let slash = key.indexOf('/'); slash !== -1; slash = key.indexOf('/', slash + 1)) {
      const parent = fold(key.slice(0, slash));
      if (byName.has(parent)) insideFile.set(parent, [...(insideFile.get(parent) ?? []), key]);
    }
  }
  for (const [parent, children] of insideFile) found.push({ group: [...(byName.get(parent) ?? []), ...children], about: 'file-folder-clash' });
  return found;
}
