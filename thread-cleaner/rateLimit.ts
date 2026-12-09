const RemovalIntervalMs = 1_100;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

export function createPacer(
  intervalMs: number,
): <T>(task: () => Promise<T>) => Promise<T> {
  let chain: Promise<void> = Promise.resolve();
  let nextStart = 0;

  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = chain.then(async () => {
      const wait = nextStart - Date.now();
      if (wait > 0) await sleep(wait);
      nextStart = Date.now() + intervalMs;
      return task();
    });
    chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

export const paceRemoval = createPacer(RemovalIntervalMs);
