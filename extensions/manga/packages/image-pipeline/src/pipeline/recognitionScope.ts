import { createCancelledError } from '../protocol';

/** Keeps independently started recognition branches owned until they settle. */
export function createRecognitionScope(parentSignal?: AbortSignal) {
  const controller = new AbortController();
  const tasks = new Set<Promise<unknown>>();
  const forwardAbort = (): void => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) forwardAbort();
  else parentSignal?.addEventListener('abort', forwardAbort, { once: true });
  const check = (): void => {
    if (!controller.signal.aborted) return;
    throw controller.signal.reason instanceof Error ? controller.signal.reason : createCancelledError();
  };
  return {
    signal: controller.signal,
    check,
    run<T>(operation: () => Promise<T>): Promise<T> {
      const task = Promise.resolve().then(() => { check(); return operation(); }).catch(error => {
        controller.abort(error);
        throw error;
      });
      tasks.add(task);
      // Attach rejection ownership immediately, including while another branch is awaited.
      void task.catch(() => undefined);
      return task;
    },
    abort(reason: unknown): void { controller.abort(reason); },
    async drain(): Promise<void> { await Promise.allSettled([...tasks]); },
    close(): void { parentSignal?.removeEventListener('abort', forwardAbort); },
  };
}
