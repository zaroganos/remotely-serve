/**
 * Runs `work` on each item, a few at a time, starting in order. After a `'stop'` or an error it starts nothing new, and
 * waits for what is under way: work that has begun must get to write down what it did.
 */
export async function runPool<T>(items: T[], atOnce: number, work: (item: T) => Promise<'go-on' | 'stop'>): Promise<'finished' | 'stopped'> {
  const queue = items.values();
  let stopped = false;
  const errors: unknown[] = [];
  const worker = async (): Promise<void> => {
    while (!stopped) {
      const next = queue.next();
      if (next.done) return;
      try {
        if ((await work(next.value)) === 'stop') stopped = true;
      } catch (error) {
        stopped = true;
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  if (errors.length) throw errors[0];
  return stopped ? 'stopped' : 'finished';
}
