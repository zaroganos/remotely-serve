import { diff3Merge, diffComm } from 'node-diff3';
import { contains } from './contains.ts';
import { isBlock, joinNote, splitNote, type NoteParts, type Property } from './units.ts';
import { mergeWords } from './words.ts';

export interface Version {
  text: string;
  /** Where and when, for example "On Laptop, 2026-12-26 14:39". */
  label: string;
  /** Just created, with nothing typed in it. */
  untouched: boolean;
}

export interface MergeInput {
  /** The text both sides had at the last sync, or `null` if there is none. */
  base: string | null;
  local: Version;
  remote: Version;
  /** Texts a new note may start with. A note that is still one of these gives way. */
  templates: string[];
}

export interface MergeResult {
  text: string;
  /** Both sides changed the same lines, so the text holds both versions between ⚠ lines. */
  clashed: boolean;
}

const CLASH_START = '==⚠ Edited in two places. Keep what you need, then delete the ⚠ lines.==';
const CLASH_END = '==⚠ End.==';
const clashLabel = (label: string): string => `==⚠ ${label}:==`;

/** Merges two versions of a note. Text typed on either side is always in the result. */
export function mergeNote({ base, local, remote, templates }: MergeInput): MergeResult {
  const mine = unixLines(local.text);
  const theirs = unixLines(remote.text);
  const before = base === null ? null : unixLines(base);
  const keep = (version: Version): MergeResult => ({ text: version.text, clashed: false });

  if (mine === theirs || mine === before) return keep(remote);
  if (theirs === before) return keep(local);

  const mineParts = splitNote(mine);
  const theirParts = splitNote(theirs);
  if (before === null) {
    const blank = (version: Version, text: string): boolean => version.untouched || templates.some((t) => unixLines(t) === text);
    if (blank(local, mine)) return keep(remote);
    if (blank(remote, theirs)) return keep(local);
    if (contains(allUnits(theirParts), allUnits(mineParts), 'fillable')) return keep(remote);
    if (contains(allUnits(mineParts), allUnits(theirParts), 'fillable')) return keep(local);
  }

  const baseParts = before === null ? null : splitNote(before);
  const body = mergeBodies(baseParts?.body ?? null, mineParts.body, theirParts.body, local.label, remote.label);
  const properties = mergeProperties(baseParts?.properties ?? null, mineParts.properties, theirParts.properties);

  // After an interrupted sync the server's note may already hold this clash.
  const bodyText = body.units.join('\n');
  const newClashes = properties.clashes.filter((text) => !bodyText.includes(`:==\n${text}\n==⚠`));
  const clash = newClashes.length ? [CLASH_START, clashLabel(local.label), ...newClashes, CLASH_END] : [];

  const text = joinNote({ properties: properties.merged, body: [...clash, ...body.units] });
  const windows = local.text.includes('\r\n') && remote.text.includes('\r\n');
  return { text: windows ? text.replaceAll('\n', '\r\n') : text, clashed: body.clashed || clash.length > 0 };
}

const unixLines = (text: string): string => text.replaceAll('\r\n', '\n');

const allUnits = ({ properties, body }: NoteParts): string[] => [...(properties ?? []).map((p) => p.text), ...body];

function mergeBodies(
  base: string[] | null,
  local: string[],
  remote: string[],
  localLabel: string,
  remoteLabel: string,
): { units: string[]; clashed: boolean } {
  const units: string[] = [];
  let clashed = false;
  const mode = base === null ? 'fillable' : 'exact';

  for (const { ok, conflict } of diff3Merge(local, base ?? shared(local, remote), remote, { excludeFalseConflicts: true })) {
    if (ok) {
      units.push(...ok);
      continue;
    }
    const { a: mine, o: before, b: theirs } = conflict;
    if (isBlank(mine) || contains(theirs, mine, mode)) units.push(...theirs);
    else if (isBlank(theirs) || contains(mine, theirs, mode)) units.push(...mine);
    else if (base !== null && before.length === 0) units.push(...keepBothAdditions(mine, theirs));
    else {
      const lines = mergeLineByLine(mine, before, theirs, localLabel, remoteLabel);
      units.push(...lines.units);
      clashed ||= lines.clashed;
    }
  }
  return { units, clashed };
}

const isBlank = (units: string[]): boolean => units.every((unit) => unit.trim() === '');

/** The units both versions have, in order: the best stand-in for an ancestor when there is none. */
function shared(local: string[], remote: string[]): string[] {
  return diffComm(local, remote).flatMap((part) => part.common ?? []);
}

/** Both devices added something at the same spot. Nothing was overwritten, so nothing needs a choice. */
function keepBothAdditions(mine: string[], theirs: string[]): string[] {
  return diffComm(mine, theirs).flatMap((part) => part.common ?? [...part.buffer2, ...part.buffer1]);
}

/** Lines changed on both sides. When they line up one to one, only those that really clash are marked. */
function mergeLineByLine(
  mine: string[],
  before: string[],
  theirs: string[],
  localLabel: string,
  remoteLabel: string,
): { units: string[]; clashed: boolean } {
  const clash = (a: string[], b: string[]): string[] => [CLASH_START, clashLabel(localLabel), ...a, clashLabel(remoteLabel), ...b, CLASH_END];
  if (mine.length !== before.length || theirs.length !== before.length) return { units: clash(mine, theirs), clashed: true };

  const units: string[] = [];
  let clashed = false;
  let openMine: string[] = [];
  let openTheirs: string[] = [];
  const closeClash = (): void => {
    if (openMine.length === 0) return;
    units.push(...clash(openMine, openTheirs));
    clashed = true;
    openMine = [];
    openTheirs = [];
  };
  for (const [i, old] of before.entries()) {
    const a = mine[i] ?? '';
    const b = theirs[i] ?? '';
    const merged = mergeUnit(old, a, b);
    if (merged === null) {
      openMine.push(a);
      openTheirs.push(b);
    } else {
      closeClash();
      units.push(merged);
    }
  }
  closeClash();
  return { units, clashed };
}

function mergeUnit(old: string, mine: string, theirs: string): string | null {
  if (mine === theirs || mine === old) return theirs;
  if (theirs === old) return mine;
  return [old, mine, theirs].some(isBlock) ? null : mergeWords(old, mine, theirs);
}

function mergeProperties(
  base: Property[] | null,
  local: Property[] | null,
  remote: Property[] | null,
): { merged: Property[] | null; clashes: string[] } {
  const sides = [base ?? [], local ?? [], remote ?? []];
  const oldTexts = new Map<string, string>();
  const myTexts = new Map<string, string>();
  const theirTexts = new Map<string, string>();
  const inOnePiece = sides.some((side) => side.some((p) => p.name === ''));
  for (const [i, target] of [oldTexts, myTexts, theirTexts].entries()) {
    const side = sides[i] ?? [];
    if (inOnePiece && side.length) target.set('', side.map((p) => p.text).join('\n'));
    if (!inOnePiece) for (const p of side) target.set(p.name, p.text);
  }

  const merged: Property[] = [];
  const clashes: string[] = [];
  for (const name of new Set([...theirTexts.keys(), ...myTexts.keys()])) {
    const old = oldTexts.get(name);
    const mine = myTexts.get(name);
    const theirs = theirTexts.get(name);
    let text: string | undefined;
    if (mine === theirs || mine === old) text = theirs;
    else if (theirs === old) text = mine;
    else {
      text = theirs ?? mine;
      if (mine !== undefined && theirs !== undefined) clashes.push(mine);
    }
    if (text !== undefined) merged.push({ name, text });
  }
  const none = merged.length === 0 && (local === null || remote === null);
  return { merged: none ? null : merged, clashes };
}
