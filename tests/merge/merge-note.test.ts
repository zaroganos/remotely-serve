import { describe, expect, test } from 'vitest';
import { mergeNote, type Version } from '../../src/merge/merge-note.ts';

const HEAD = '==⚠ Edited on more than one device. Keep what you need, then delete the ⚠ lines.==';
const LAPTOP = '==⚠ On Laptop, T1:==';
const OTHER = '==⚠ On another device, T2:==';
const END = '==⚠ End.==';

const version = (text: string, label = '', untouched = false): Version => ({ text, label, untouched });
const merge = (base: string | null, local: string, remote: string) =>
  mergeNote({ base, local: version(local, 'On Laptop, T1'), remote: version(remote, 'On another device, T2'), templates: [] });

describe('with a common ancestor', () => {
  test('edits in different places merge', () => {
    expect(merge('a\nb\nc', 'a1\nb\nc', 'a\nb\nc1')).toEqual({ text: 'a1\nb\nc1', clashed: false });
  });
  test('different words of one line merge', () => {
    expect(merge('the red fox runs', 'the blue fox runs', 'the red fox sleeps').text).toBe('the blue fox sleeps');
  });
  test('neighbouring lines changed on different devices merge', () => {
    expect(merge('- [ ] a\n- [ ] b', '- [x] a\n- [ ] b', '- [ ] a\n- [x] b')).toEqual({ text: '- [x] a\n- [x] b', clashed: false });
  });
  test('lines added at the same spot are both kept, unmarked', () => {
    expect(merge('# Log', '# Log\n- mine', '# Log\n- yours')).toEqual({ text: '# Log\n- yours\n- mine', clashed: false });
    expect(merge('x', 'x\n## Log\nmine', 'x\n## Log\nyours').text).toBe('x\n## Log\nyours\nmine');
  });
  test('the same words clash, and both are kept', () => {
    expect(merge('x\nold\ny', 'x\nmine\ny', 'x\nyours\ny')).toEqual({
      clashed: true,
      text: ['x', HEAD, LAPTOP, 'mine', OTHER, 'yours', END, 'y'].join('\n'),
    });
  });
  test('an edit beats a removal of the same line', () => {
    expect(merge('a\nb\nc', 'a\nc', 'a\nb2\nc')).toEqual({ text: 'a\nb2\nc', clashed: false });
    expect(merge('a\nb\nc', 'a\nb2\nc', 'a\n\nc')).toEqual({ text: 'a\nb2\nc', clashed: false });
  });
  test('merging the merged note again changes nothing', () => {
    const once = merge('x\nold\ny', 'x\nmine\ny', 'x\nyours\ny').text;
    expect(merge('x\nold\ny', 'x\nmine\ny', once)).toEqual({ text: once, clashed: false });
    expect(merge('x\nold\ny', once, 'x\nyours\ny')).toEqual({ text: once, clashed: false });
  });
  test('a third version joins the clash instead of nesting inside it', () => {
    const block = [HEAD, LAPTOP, 'one', OTHER, 'two', END];
    const phone = (base: string | null, local: string, remote: string) =>
      mergeNote({ base, local: version(local, 'On Phone, T3'), remote: version(remote, 'On another device, T4'), templates: [] });
    const joined = ['x', HEAD, '==⚠ On Phone, T3:==', 'three', ...block.slice(1), 'y'].join('\n');
    const remote = ['x', ...block, 'y'].join('\n');
    expect(phone('x\nold\ny', 'x\nthree\ny', remote)).toEqual({ text: joined, clashed: true });
    expect(phone('x\nold\ny', 'x\nthree\ny', joined)).toEqual({ text: joined, clashed: false });
    expect(phone('x\nold\ny', remote, 'x\nthree\ny').text).toBe(
      ['x', ...block.slice(0, -1), '==⚠ On another device, T4:==', 'three', END, 'y'].join('\n'),
    );
  });
  test('a line beside a clash that is changed again keeps one flat block', () => {
    const { text } = merge('x\nold\nmore\ny', ['x', HEAD, LAPTOP, 'one', OTHER, 'two', END, 'more1', 'y'].join('\n'), 'x\nthree\ny');
    expect(text.split('\n').filter((l) => l === HEAD)).toHaveLength(1);
    for (const word of ['one', 'two', 'three', 'more1']) expect(text.split('\n')).toContain(word);
    expect(merge('x\nold\nmore\ny', ['x', HEAD, LAPTOP, 'one', OTHER, 'two', END, 'more1', 'y'].join('\n'), text).text).toBe(text);
  });
  test('an existing clash is merged whole, not matched line by line inside', () => {
    // The clash holds "a" and "b", the very lines the other device started from.
    const clash = [HEAD, LAPTOP, 'other', OTHER, 'a', 'b', END].join('\n');
    const { text } = merge('a\nb', 'a1\nb', clash);
    expect(text.split('\n').filter((l) => l === HEAD)).toHaveLength(1);
    expect(text).toBe([HEAD, LAPTOP, 'a1', 'b', LAPTOP, 'other', OTHER, 'a', 'b', END].join('\n'));
  });
  test('a clash block that starts with a divider keeps all its text', () => {
    const halfResolved = [HEAD, '---', 'precious', '---', OTHER, 'two', END].join('\n');
    const { text } = merge('old', halfResolved, 'three');
    for (const line of ['precious', 'two', 'three']) expect(text.split('\n')).toContain(line);
  });
  test.each([['lines', '\n'], ['words on one line', ' ']])('a note of 150,000 %s merges', (_name, separator) => {
    const base = Array.from({ length: 150_000 }, (_, i) => `w${i}`).join(separator);
    const { text, clashed } = merge(base, `mine${separator}${base}`, `${base}${separator}theirs`);
    expect(clashed).toBe(false);
    expect(text === `mine${separator}${base}${separator}theirs`).toBe(true);
  });
  test('line endings alone are not a change', () => {
    expect(merge('a\nb', 'a\r\nb', 'a\nb')).toEqual({ text: 'a\nb', clashed: false });
    expect(merge('a\nb\nc', 'a1\r\nb\r\nc', 'a\nb\nc1').text).toBe('a1\nb\nc1');
    expect(merge('a\r\nb\r\nc', 'a1\r\nb\r\nc', 'a\r\nb\r\nc1').text).toBe('a1\r\nb\r\nc1');
  });
  test('a clash in a table keeps two whole tables', () => {
    const table = (v: string) => `| a |\n|---|\n| ${v} |`;
    const { text } = merge(table('0'), table('1'), table('2'));
    expect(text).toBe([HEAD, LAPTOP, table('1'), OTHER, table('2'), END].join('\n'));
  });
});

describe('without a common ancestor', () => {
  const fresh = '# Day\n#### Morning\n- [ ] \n#### Evening\n- [ ] ';
  const filled = '# Day\n#### Morning\n- [x] call bank\n#### Evening\n- [ ] ';

  test('a filled daily note beats a fresh one', () => {
    expect(merge(null, fresh, filled)).toEqual({ text: filled, clashed: false });
    expect(merge(null, filled, fresh)).toEqual({ text: filled, clashed: false });
  });
  test('an untouched new note gives way even if nothing matches', () => {
    expect(mergeNote({ base: null, local: version('new template', '', true), remote: version('old day'), templates: [] }).text).toBe('old day');
    expect(mergeNote({ base: null, local: version('my day'), remote: version('new template'), templates: ['new template'] }).text).toBe('my day');
  });
  test('an empty new note gives way', () => {
    expect(merge(null, '', 'old day')).toEqual({ text: 'old day', clashed: false });
  });
  test('both typed something, and both are kept', () => {
    expect(merge(null, '# Day\nmine', '# Day\nyours')).toEqual({
      clashed: true,
      text: ['# Day', HEAD, LAPTOP, 'mine', OTHER, 'yours', END].join('\n'),
    });
  });
});

describe('properties', () => {
  const base = '---\nmood: ok\ntags: a\n---\nx';

  test('different properties merge', () => {
    expect(merge(base, '---\nmood: good\ntags: a\n---\nx', '---\nmood: ok\ntags: b\n---\nx').text).toBe('---\nmood: good\ntags: b\n---\nx');
  });
  test('a clash leaves valid properties, and the other value below them', () => {
    const local = '---\nmood: good\ntags: a\n---\nx';
    const { text, clashed } = merge(base, local, '---\nmood: bad\ntags: b\n---\nx');
    expect({ text, clashed }).toEqual({ clashed: true, text: `---\nmood: bad\ntags: b\n---\n${HEAD}\n${LAPTOP}\nmood: good\n${END}\nx` });
    expect(merge(base, local, text)).toEqual({ text, clashed: false });
  });
  test('two properties that clash at once are not repeated when merged again', () => {
    const two = '---\nmood: ok\nrain: no\n---\nx';
    const local = '---\nmood: good\nrain: some\n---\nx';
    const { text } = merge(two, local, '---\nmood: bad\nrain: lots\n---\nx');
    expect(merge(two, local, text)).toEqual({ text, clashed: false });
    expect(merge(two, `${local}\nmore`, text).text.split('\n').filter((l) => l === HEAD)).toHaveLength(1);
  });
  test('an edit beats a removal', () => {
    expect(merge(base, '---\ntags: a\n---\nx', '---\nmood: bad\ntags: a\n---\nx').text).toBe('---\nmood: bad\ntags: a\n---\nx');
  });
  test('properties added on one side only are kept', () => {
    expect(merge('x\ny', '---\nmood: ok\n---\nx\ny', 'x\ny2').text).toBe('---\nmood: ok\n---\nx\ny2');
  });
  test('removing all properties on one side removes them', () => {
    expect(merge('---\na: 1\n---\nx\ny', 'x\ny', '---\na: 1\n---\nx\ny2').text).toBe('x\ny2');
  });
});
