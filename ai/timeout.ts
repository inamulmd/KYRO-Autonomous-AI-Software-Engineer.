// Also bounds adapters that ignore AbortSignal. A late response has no execution authority.
export async function limited<T>(parent: AbortSignal, ms: number, label: string,
  operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const timeout = setTimeout(() => controller.abort(new Error(label + " timed out")), ms);
  const deadline = Date.now() + ms;
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([stopped, operation(signal)]);
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error(label + " timed out");
    return result;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}
