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
  /** Files an earlier sync asked about. Such a file stays a question until it is answered, or no longer on one side only. */
  undecided: string[];
}

type Delete = Extract<Action, { do: 'delete-local' | 'delete-remote' }>;
const isDelete = (action: Action): action is Delete => action.do === 'delete-local' || action.do === 'delete-remote';

/** How many deletes on one side go through without asking: 5% of the vault, at least 3 and at most 20. */
export function deleteLimit(recordCount: number): number {
  return Math.max(3, Math.min(20, Math.floor(recordCount * 0.05)));
}

/**
 * Whether the records describe a server folder that is gone: the person said so, the server was restored from a backup,
 * or not one recorded file is there. They are worthless then. Followed anyway, they would make every file that isn't back
 * yet look deleted, and every file that is back, however old, look like a newer version.
 */
export function serverReplaced(
  { remote, records, restored }: Pick<BrakeInput, 'remote' | 'records'> & { restored: boolean },
  answers: Answer[],
): boolean {
  if (records.length === 0) return false;
  if (remote === null || remote.length === 0) return answers.some((a) => a.to === 'server-empty');
  if (restored) return true;
  const there = new Set(remote.map((f) => f.fileId));
  return !records.some((r) => there.has(r.fileId));
}

export interface Braked {
  actions: Action[];
  questions: Question[];
  /** What is undecided until these actions are done. */
  undecided: string[];
}

/** Holds back the parts of a plan that could be a mistake, and turns them into questions. */
export function applyBrakes(plan: Plan, input: BrakeInput, answers: Answer[]): Braked {
  const serverEmpty = input.remote === null || input.remote.length === 0;
  if (serverEmpty && input.records.length > 0) {
    return { actions: [], questions: [{ ask: 'server-empty' }], undecided: input.undecided };
  }

  const here = new Set(input.local.map((f) => f.key));
  const there = new Set(input.remote?.map((f) => f.key));
  const undecided = new Set(input.undecided);
  for (const action of plan.actions) if ('from' in action && undecided.delete(action.from)) undecided.add(action.to);
  // With no records, a file only this device has may be new, or may have been deleted elsewhere.
  if (input.records.length === 0 && !serverEmpty) for (const key of here) undecided.add(key);

  const questions: Question[] = [];
  const doubtful = holdOnlyHere(plan.actions, input, undecided, answers, questions);
  const actions = holdLargeDeletes(doubtful, input.records.length, undecided, answers, questions);
  for (const question of questions) if ('keys' in question) for (const key of question.keys) undecided.add(key);
  return { actions, questions, undecided: [...undecided].filter((key) => here.has(key) !== there.has(key)) };
}

function holdOnlyHere(actions: Action[], input: BrakeInput, undecided: Set<string>, answers: Answer[], questions: Question[]): Action[] {
  const records = new Set(input.records.map((r) => r.key));
  const hashes = new Map(input.local.map((f) => [f.key, f.hash]));
  const isDoubtful = (action: Action): boolean =>
    action.do === 'upload' && action.ifMatch === null && !records.has(action.key) && undecided.has(action.key);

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

function holdLargeDeletes(
  actions: Action[],
  recordCount: number,
  undecided: Set<string>,
  answers: Answer[],
  questions: Question[],
): Action[] {
  const choice = new Map<string, 'delete' | 'bring-back'>();
  for (const a of answers) {
    if (a.to === 'large-delete') for (const key of a.keys) choice.set(key, a.choice);
    if (a.to === 'only-here' && a.choice === 'trash') for (const key of a.keys) choice.set(key, 'delete');
  }
  const held = new Set<Action>();
  for (const side of ['remote', 'local'] as const) {
    const unanswered = actions.filter((a): a is Delete => a.do === `delete-${side}` && !choice.has((a as Delete).key));
    // Deletes that were held before stay held, however few are left.
    const doubtful = unanswered.length > deleteLimit(recordCount) ? unanswered : unanswered.filter((a) => undecided.has(a.key));
    if (doubtful.length === 0) continue;
    for (const action of doubtful) held.add(action);
    questions.push({ ask: 'large-delete', side, keys: doubtful.map((a) => a.key) });
  }
  return actions.flatMap((action): Action[] => {
    if (held.has(action)) return [];
    if (!isDelete(action) || choice.get(action.key) !== 'bring-back') return [action];
    return [action.do === 'delete-remote' ? { do: 'download', key: action.key, expectHash: null, bringBack: true } : { do: 'upload', key: action.key, ifMatch: null }];
  });
}
