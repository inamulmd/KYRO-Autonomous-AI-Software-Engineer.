export class AttemptTimeout extends Error {
  constructor(label:string){super(label+" timed out");}
}

// Also bounds adapters that ignore AbortSignal. A late response has no execution authority.
export async function limited<T>(parent: AbortSignal, ms: number, label: string,
  operation: (signal: AbortSignal, extendTo: (totalMs:number)=>void) => Promise<T>): Promise<T> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const start = Date.now();
  const expire = () => controller.abort(new AttemptTimeout(label));
  let timeout = setTimeout(expire, ms);
  let deadline = start + ms;
  let closed = false;
  // Extensions use total elapsed time. Repeated headers cannot reset the clock.
  const extendTo = (totalMs:number) => {
    const now = Date.now();
    if (closed || signal.aborted || now >= deadline || !Number.isFinite(totalMs) || start + totalMs <= deadline) return;
    clearTimeout(timeout);
    deadline = start + totalMs;
    timeout = setTimeout(expire, deadline - now);
  };
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([stopped, operation(signal, extendTo)]);
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new AttemptTimeout(label);
    return result;
  } finally {
    closed = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}
