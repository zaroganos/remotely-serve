import { expect, test } from 'vitest';
import { brokenPromises, runHistory, type Step } from './history.ts';

/** Histories that once broke a promise, as small as the simulator could make them. */
const HISTORIES: [string, Step[]][] = [
  ['a stale rename, then a move that failed half-way', [
    {"device": 0, "act": {"do": "create", "name": 2, "lines": 2}},
    {"device": 0, "sync": {"kind": "fails", "request": 4}},
    {"device": 0, "act": {"do": "create", "name": 0, "lines": 1}},
    {"device": 1, "sync": {"kind": "crash", "operation": 4}},
    {"device": 1, "act": {"do": "rename", "file": 0, "name": 1}},
    {"device": 2, "sync": {"kind": "person", "operation": 1, "act": {"do": "edit", "file": 0, "edit": {"how": "add-line", "at": 0}}}},
    {"device": 1, "sync": {"kind": "crash", "operation": 6}},
    {"device": 0, "sync": {"kind": "fails", "request": 4}},
    {"device": 2, "sync": {"kind": "person", "operation": 1, "act": {"do": "edit", "file": 0, "edit": {"how": "change-word", "at": 3}}}},
    {"device": 2, "act": {"do": "edit", "file": 3, "edit": {"how": "add-line", "at": 0}}},
    {"device": 1, "sync": null},
    {"device": 2, "sync": {"kind": "person", "operation": 2, "act": {"do": "rename", "file": 0, "name": 1}}},
  ]],
  ['new content with the size and time of the old record', [
    {"device": 0, "act": {"do": "open-daily-note"}},
    {"device": 0, "sync": {"kind": "crash", "operation": 5}},
    {"device": 1, "sync": {"kind": "person", "operation": 1, "act": {"do": "edit", "file": 0, "edit": {"how": "add-line", "at": 0}}}},
    {"device": 0, "act": {"do": "create", "name": 0, "lines": 1}},
    {"device": 0, "act": {"do": "edit", "file": 1, "edit": {"how": "add-line", "at": 0}}},
    {"device": 1, "act": {"do": "edit", "file": 0, "edit": {"how": "tick", "at": 2}}},
    {"device": 0, "sync": {"kind": "fails", "request": 5}},
    {"device": 1, "sync": {"kind": "crash", "operation": 6}},
    {"device": 0, "sync": {"kind": "crash", "operation": 7}},
  ]],
];

test.each(HISTORIES)('%s', async (_name, steps) => {
  expect(brokenPromises(await runHistory(steps))).toEqual([]);
});
