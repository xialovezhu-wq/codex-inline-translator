import { BackgroundImageWorker, type BackgroundImageWorkerDependencies } from './backgroundImageWorker';

/** Each member keeps its existing one-job lease/cancellation contract. */
export class BackgroundImageWorkerPool {
  private readonly workers: BackgroundImageWorker[];

  constructor(dependencies: BackgroundImageWorkerDependencies, readonly concurrency = 1) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 30) throw new RangeError('图片并发数必须为 1–30');
    this.workers = Array.from({ length: concurrency }, (_, index) => new BackgroundImageWorker({
      ...dependencies,
      workerId: dependencies.workerId ? `${dependencies.workerId}-${index}` : undefined,
    }));
  }

  async kick(): Promise<void> { await Promise.all(this.workers.map(worker => worker.kick())); }
  pause(): void { this.workers.forEach(worker => worker.pause()); }
  stop(): void { this.workers.forEach(worker => worker.stop()); }
}
