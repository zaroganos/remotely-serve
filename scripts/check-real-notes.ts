/**
 * Runs the merge code over a real vault. It only reads, and prints counts and sizes, never text or file names.
 *
 *   node scripts/check-real-notes.ts <vault> <daily-notes folder> <template file>
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isMergeable } from '../src/core/keys.ts';
import { mergeNote, type MergeResult } from '../src/merge/merge-note.ts';
import { joinNote, splitNote } from '../src/merge/units.ts';

const [vault, dailyFolder, templateFile] = process.argv.slice(2);
if (!vault || !dailyFolder || !templateFile) {
  console.error('usage: node scripts/check-real-notes.ts <vault> <daily-notes folder> <template file>');
  process.exit(2);
}

interface Note {
  path: string;
  text: string;
}

const notes: Note[] = [];
let notUtf8 = 0;
function collect(folder: string): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (/^[._]/.test(entry.name)) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) collect(path);
    else if (entry.isFile() && isMergeable(entry.name)) {
      try {
        notes.push({ path: relative(vault as string, path), text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) });
      } catch {
        notUtf8++;
      }
    }
  }
}
collect(vault);

const unix = (text: string): string => text.replaceAll('\r\n', '\n');
const side = (text: string) => ({ text, label: 'x', untouched: false });
let slowest = { ms: 0, size: 0 };
const merge = (base: string | null, local: string, remote: string, templates: string[] = []): MergeResult => {
  const start = performance.now();
  const result = mergeNote({ base, local: side(local), remote: side(remote), templates });
  const ms = performance.now() - start;
  if (ms > slowest.ms) slowest = { ms, size: Math.max(local.length, remote.length) };
  return result;
};

function report(name: string, tried: Note[], ok: (note: Note) => boolean): void {
  const failed = tried.filter((note) => !ok(note));
  const sizes = failed.slice(0, 5).map((n) => n.text.length);
  console.log(`${name}: ${tried.length - failed.length} of ${tried.length}${failed.length ? ` (failed: ${failed.length}, first sizes: ${sizes.join(', ')})` : ''}`);
}

console.log(`notes: ${notes.length}, not valid UTF-8: ${notUtf8}, with Windows line endings: ${notes.filter((n) => n.text.includes('\r\n')).length}`);
report('split and joined unchanged', notes, ({ text }) => joinNote(splitNote(unix(text))) === unix(text));
report('a line added at the top here and at the bottom there merges without a clash', notes, ({ text }) => {
  const { text: merged, clashed } = merge(text, `added here\n${text}`, `${text}\nadded there`);
  return !clashed && unix(merged) === unix(`added here\n${text}\nadded there`);
});

const template = readFileSync(join(vault, templateFile), 'utf8');
const headings = unix(template).split('\n').filter((line) => line.startsWith('#'));
const daily = notes.filter((n) => n.path.startsWith(`${dailyFolder.replace(/\/$/, '')}/`) && unix(n.text) !== unix(template));
const current = daily.filter((n) => headings.every((h) => unix(n.text).split('\n').includes(h)));
const survives = (templates: string[]) => ({ text }: Note): boolean =>
  merge(null, template, text, templates).text === text && merge(null, text, template, templates).text === text;
report('daily note beats the blank template, template known', daily, survives([template]));
report('daily note beats the blank template, template not known, notes from this template', current, survives([]));
console.log(`slowest merge: ${slowest.ms.toFixed(0)} ms, for ${Math.round(slowest.size / 1024)} KB`);
