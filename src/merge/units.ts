export interface Property {
  /** `''` when the properties can't be told apart and are kept as one piece. */
  name: string;
  /** The whole property, including its indented or list lines. */
  text: string;
}

export interface NoteParts {
  properties: Property[] | null;
  /** Each item is one line, or one whole table, code block, maths block or clash. */
  body: string[];
}

export const CLASH_START = '==⚠ Edited on more than one device. Keep what you need, then delete the ⚠ lines.==';
export const CLASH_END = '==⚠ End.==';

const TABLE = /^\s*\|/;
const FENCE = /^\s*(`{3,}|~{3,})/;
const MATHS = /^\s*\$\$/;
const PROPERTY = /^([^\s:#-][^:]*):(?:\s|$)/;

/** Splits a note into units that are merged whole. Expects `\n` line endings. */
export function splitNote(text: string): NoteParts {
  const lines = text.split('\n');
  const close = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  if (close === -1) return { properties: null, body: splitBody(lines) };
  return { properties: splitProperties(lines.slice(1, close)), body: splitBody(lines.slice(close + 1)) };
}

export function joinNote({ properties, body }: NoteParts): string {
  const head = properties === null ? [] : ['---', ...properties.map((p) => p.text), '---'];
  return [...head, ...body].join('\n');
}

export function isBlock(unit: string): boolean {
  return unit.includes('\n') || TABLE.test(unit) || FENCE.test(unit) || MATHS.test(unit);
}

function splitProperties(lines: string[]): Property[] {
  const properties: Property[] = [];
  const names = new Set<string>();
  for (const line of lines) {
    const name = PROPERTY.exec(line)?.[1]?.trim();
    const last = properties.at(-1);
    if (name === undefined) {
      if (!last) return [{ name: '', text: lines.join('\n') }];
      last.text += `\n${line}`;
    } else {
      if (names.has(name)) return [{ name: '', text: lines.join('\n') }];
      names.add(name);
      properties.push({ name, text: line });
    }
  }
  return properties;
}

/** Splits text that has no properties. */
export function splitBody(lines: string[]): string[] {
  const units: string[] = [];
  for (let start = 0; start < lines.length; ) {
    const end = unitEnd(lines, start);
    units.push(lines.slice(start, end).join('\n'));
    start = end;
  }
  return units;
}

/** The index just after the unit that begins at `start`. */
function unitEnd(lines: string[], start: number): number {
  const line = lines[start] ?? '';
  if (line === CLASH_START) return Math.max(start, lines.indexOf(CLASH_END, start)) + 1;
  if (TABLE.test(line)) {
    let end = start + 1;
    while (end < lines.length && TABLE.test(lines[end] ?? '')) end++;
    return end;
  }
  const fence = FENCE.exec(line)?.[1];
  if (fence) {
    const closing = new RegExp(`^\\s*\\${fence[0]}{${fence.length},}\\s*$`);
    const end = lines.findIndex((l, i) => i > start && closing.test(l));
    return end === -1 ? lines.length : end + 1;
  }
  if (MATHS.test(line) && !/\S.*\$\$\s*$/.test(line.trimStart().slice(2))) {
    const end = lines.findIndex((l, i) => i > start && /\$\$\s*$/.test(l));
    return end === -1 ? start + 1 : end + 1;
  }
  return start + 1;
}
