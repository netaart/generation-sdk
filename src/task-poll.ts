export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/** Yield immediately, then wait `intervalMs` between later ticks; without `maxWaitMs`, keep ticking. */
export async function* taskPollTicks(maxWaitMs: number | undefined, intervalMs: number): AsyncGenerator<void> {
  const startedAt = Date.now();
  while (maxWaitMs === undefined || Date.now() - startedAt <= maxWaitMs) {
    yield;
    if (maxWaitMs !== undefined) {
      const remainingMs = maxWaitMs - (Date.now() - startedAt);
      if (remainingMs <= 0) return;
      if (remainingMs < intervalMs) {
        await sleep(remainingMs);
        return;
      }
    }
    await sleep(intervalMs);
  }
}
