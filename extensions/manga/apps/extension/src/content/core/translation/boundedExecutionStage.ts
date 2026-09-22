/** Bound a preparatory operation, and detach its listeners on every outcome. */
export function boundedExecutionStage<T>(
  run: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  if (parentSignal.aborted) return Promise.reject(parentSignal.reason);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: () => void;
  const result = new Promise<T>((resolve, reject) => {
    onAbort = () => {
      controller.abort(parentSignal.reason);
      reject(parentSignal.reason);
    };
    parentSignal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      const error = Object.assign(new Error(timeoutMessage), { code: 'IMAGE_TRANSLATION_STAGE_TIMEOUT', retryable: true });
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return run(controller.signal);
    }).then(resolve, reject);
  });
  return result.finally(() => {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onAbort);
  });
}
