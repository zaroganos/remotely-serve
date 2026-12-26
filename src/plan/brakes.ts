import type { FileRecord, LocalEntry, RemoteEntry } from '../core/types.ts';
import type { Action, Plan } from './plan.ts';

export type Question =
  /** `side` is where the files would be deleted. */
  | { ask: 'large-delete'; side: 'local' | 'remote'; keys: string[] }
  | { ask: 'server-empty' }
  | { ask: 'only-here'; keys: string[] };

/** "Not now" is no answer. An answer covers only the files it lists. */
export type Answer =
  | { to: 'large-delete'; choice: 'delete' | 'bring-back'; keys: string[] }
  | { to: 'server-empty'; choice: 'upload-vault' }
  | { to: 'only-here'; choice: 'upload' | 'trash'; keys: string[] };

export interface BrakeInput {
  local: LocalEntry[];
  /** `null` when the server folder doesn't exist. */
  remote: RemoteEntry[] | null;
  records: FileRecord[];
  /** Files an earlier sync asked about with `only-here`, still without an answer. */
  undecided: string[];
}

type Delete = Extract<Action, { do: 'delete-local' | 'delete-remote' }>;
const isDelete = (action: Action): action is Delete => action.do === 'delete-local' || action.do === 'delete-remote';

/** How many deletes on one side go through without asking: 5% of the vault, at least 3 and at most 20. */
export function deleteLimit(recordCount: number): number {
  return Math.max(3, Math.min(20, Math.floor(recordCount * 0.05)));
}

/** Holds back the parts of a plan that could be a mistake, and turns them into questions. */
export function applyBrakes(plan: Plan, input: BrakeInput, answers: Answer[]): { actions: Action[]; questions: Question[] } {
  const serverEmpty = input.remote === null || input.remote.length === 0;
  if (serverEmpty && input.records.length > 0) {
    if (!answers.some((a) => a.to === 'server-empty')) return { actions: [], questions: [{ ask: 'server-empty' }] };
    return { actions: uploadVault(input), questions: [] };
  }

  const questions: Question[] = [];
  const doubtful = holdOnlyHere(plan.actions, input, serverEmpty, answers, questions);
  return { actions: holdLargeDeletes(doubtful, input.records.length, answers, questions), questions };
}

function uploadVault({ local, records }: BrakeInput): Action[] {
  const here = new Set(local.map((f) => f.key));
  return [
    ...local.map(({ key }): Action => ({ do: 'upload', key, ifMatch: null })),
    ...records.filter((r) => !here.has(r.key)).map(({ key }): Action => ({ do: 'forget', key })),
  ];
}

/** With no record, a file only this device has may be new, or may have been deleted elsewhere. */
function holdOnlyHere(actions: Action[], input: BrakeInput, serverEmpty: boolean, answers: Answer[], questions: Question[]): Action[] {
  const records = new Set(input.records.map((r) => r.key));
  const hashes = new Map(input.local.map((f) => [f.key, f.hash]));
  const undecided = new Set(input.undecided);
  const isDoubtful = (action: Action): boolean =>
    action.do === 'upload' && !records.has(action.key) && action.ifMatch === null && (undecided.has(action.key) || (records.size === 0 && !serverEmpty));

  const held: string[] = [];
  const result = actions.flatMap((action): Action[] => {
    if (action.do !== 'upload' || !isDoubtful(action)) return [action];
    const answer = answers.find((a) => a.to === 'only-here' && a.keys.includes(action.key));
    if (answer?.to === 'only-here' && answer.choice === 'upload') return [action];
    if (answer?.to === 'only-here') return [{ do: 'delete-local', key: action.key, expectHash: hashes.get(action.key) ?? '' }];
    held.push(action.key);
    return [];
  });
  if (held.length) questions.push({ ask: 'only-here', keys: held });
  return result;
}

function holdLargeDeletes(actions: Action[], recordCount: number, answers: Answer[], questions: Question[]): Action[] {
  const choice = new Map<string, 'delete' | 'bring-back'>();
  for (const a of answers) {
    if (a.to === 'large-delete') for (const key of a.keys) choice.set(key, a.choice);
    if (a.to === 'only-here' && a.choice === 'trash') for (const key of a.keys) choice.set(key, 'delete');
  }
  const held = new Set<Action>();
  for (const side of ['remote', 'local'] as const) {
    const open = actions.filter((a): a is Delete => a.do === `delete-${side}` && !choice.has((a as Delete).key));
    if (open.length <= deleteLimit(recordCount)) continue;
    for (const action of open) held.add(action);
    questions.push({ ask: 'large-delete', side, keys: open.map((a) => a.key) });
  }
  return actions.flatMap((action): Action[] => {
    if (held.has(action)) return [];
    if (!isDelete(action) || choice.get(action.key) !== 'bring-back') return [action];
    return [action.do === 'delete-remote' ? { do: 'download', key: action.key, expectHash: null, bringBack: true } : { do: 'upload', key: action.key, ifMatch: null }];
  });
}
