// Bounded concurrency for leaf I/O. Only wrap leaf operations (readdir / lstat / read), never a task that itself waits
// on other limited tasks, or a full pool of parents would starve its own children.
export const limited = (max: number): (<T>(task: () => Promise<T>) => Promise<T>) => {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    // A finished task hands its slot straight to the next waiter, so `active` never exceeds `max`.
    if (active < max) active += 1;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await task(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
};
