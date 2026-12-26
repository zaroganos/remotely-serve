import { diff3Merge, diffComm } from 'node-diff3';
import { contains } from './contains.ts';
import { CLASH_END, CLASH_START, isBlock, joinNote, splitBody, splitNote, type NoteParts, type Property } from './units.ts';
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
  /** Both sides changed the same lines, so the text now holds both versions between ⚠ lines. */
  clashed: boolean;
}

const CLASH_LABEL = /^==⚠ .*:==$/;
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
  const inClashes = ['', ...opened(body.units.filter(isClash)), ''].join('\n');
  const newClashes = properties.clashes.filter((text) => !inClashes.includes(`\n${text}\n`));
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
  const units: string[][] = [];
  let clashed = false;
  const mode = base === null ? 'fillable' : 'exact';

  for (const { ok, conflict } of diff3Merge(local, base ?? shared(local, remote), remote, { excludeFalseConflicts: true })) {
    if (ok) {
      units.push(ok);
      continue;
    }
    const { a: mine, o: before, b: theirs } = conflict;
    if (isBlank(mine) || contains(opened(theirs), opened(mine), mode)) units.push(theirs);
    else if (isBlank(theirs) || contains(opened(mine), opened(theirs), mode)) units.push(mine);
    else if (base !== null && before.length === 0) units.push(keepBothAdditions(mine, theirs));
    else {
      const lines = mergeLineByLine(mine, before, theirs, localLabel, remoteLabel);
      units.push(lines.units);
      clashed ||= lines.clashed;
    }
  }
  return { units: units.flat(), clashed };
}

/** The same units, with clash blocks opened up, so the versions inside can be compared. */
const opened = (units: string[]): string[] => units.flatMap((u) => (isClash(u) ? splitBody(u.slice(CLASH_START.length + 1, -CLASH_END.length - 1).split('\n')) : [u]));
const isClash = (unit: string): boolean => unit.startsWith(`${CLASH_START}\n`) && unit.endsWith(`\n${CLASH_END}`);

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
  if (mine.length !== before.length || theirs.length !== before.length) return makeClash(mine, theirs, localLabel, remoteLabel);

  const units: string[] = [];
  let clashed = false;
  let openMine: string[] = [];
  let openTheirs: string[] = [];
  const closeClash = (): void => {
    if (openMine.length === 0) return;
    const clash = makeClash(openMine, openTheirs, localLabel, remoteLabel);
    units.push(...clash.units);
    clashed ||= clash.clashed;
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

interface ClashVersion {
  label: string;
  units: string[];
}

/** Puts both versions in one block. A side that already is a clash adds its versions to it, so blocks never nest. */
function makeClash(mine: string[], theirs: string[], localLabel: string, remoteLabel: string): { units: string[]; clashed: boolean } {
  const myVersions = versionsIn(mine, localLabel);
  const theirVersions = versionsIn(theirs, remoteLabel);
  const missing = (from: ClashVersion[], others: ClashVersion[]): ClashVersion[] => from.filter((v) => !others.some((o) => sameVersion(v, o)));
  if (missing(myVersions, theirVersions).length === 0) return { units: theirs, clashed: false };
  const added = missing(theirVersions, myVersions);
  if (added.length === 0) return { units: mine, clashed: false };
  const versions = [...myVersions, ...added].flatMap((v) => [v.label, ...v.units]);
  return { units: [[CLASH_START, ...versions, CLASH_END].join('\n')], clashed: true };
}

const sameVersion = (a: ClashVersion, b: ClashVersion): boolean => a.label === b.label && a.units.join('\n') === b.units.join('\n');

/** The versions held by clash blocks in `units`, after whatever is outside them, which is a version of its own. */
function versionsIn(units: string[], label: string): ClashVersion[] {
  const outside: ClashVersion = { label: clashLabel(label), units: [] };
  const inside: ClashVersion[] = [];
  for (const unit of units) {
    if (!isClash(unit)) {
      outside.units.push(unit);
      continue;
    }
    let current = outside;
    for (const line of opened([unit])) {
      if (CLASH_LABEL.test(line)) inside.push((current = { label: line, units: [] }));
      else current.units.push(line);
    }
  }
  return inside.length && isBlank(outside.units) ? inside : [outside, ...inside];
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
