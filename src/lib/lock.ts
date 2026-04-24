/**
 * Per-key serialization lock. All invocations `withLock(key, fn)` for the same
 * key run strictly sequentially, in submission order, even across concurrent
 * async callers. Different keys are independent.
 *
 * Why: `proc_start` with `if_running: "restart"`, `proc_restart`, and
 * `proc_remove` all read-then-write the registry entry for a given name. Two
 * concurrent calls with the same name would race and could orphan a child.
 */

const chains = new Map<string, Promise<unknown>>();

export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  // Each link of the chain catches so one failure doesn't poison the next.
  const safePrev = prev.then(noop, noop);
  const next: Promise<T> = safePrev.then(fn);
  chains.set(key, next);
  try {
    return await next;
  } finally {
    // Release the slot only if we're still the tail.
    if (chains.get(key) === next) chains.delete(key);
  }
}

function noop(): void { /* intentional */ }
