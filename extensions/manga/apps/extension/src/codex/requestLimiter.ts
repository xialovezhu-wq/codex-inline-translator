/** Limit active HTTP work; queued cancellation never invokes the request. */
export function createRequestLimiter(limit: number) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('请求并发上限必须为正整数');
  const pending: Array<{ start(): void }> = [];
  let active = 0;
  const pump = (): void => {
    while (active < limit && pending.length) pending.shift()!.start();
  };
  return function run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new DOMException('已取消', 'AbortError'));
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        const index = pending.indexOf(task);
        if (index < 0) return;
        pending.splice(index, 1);
        signal?.removeEventListener('abort', abort);
        reject(new DOMException('已取消', 'AbortError'));
      };
      const task = {
        start() {
          signal?.removeEventListener('abort', abort);
          active += 1;
          // Active requests use their original AbortSignal. Keep the slot until their HTTP work settles.
          void Promise.resolve().then(() => {
            if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
            return operation();
          }).then(resolve, reject).finally(() => { active -= 1; pump(); });
        },
      };
      pending.push(task);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      pump();
    });
  };
}
