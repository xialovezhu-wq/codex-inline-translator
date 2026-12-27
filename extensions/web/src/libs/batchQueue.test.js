import { getBatchQueue } from "./batchQueue";

let queueId = 0;
const createBatchQueue = (taskFn, options) =>
  getBatchQueue(`batch-queue-test-${queueId++}`, taskFn, options);

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
};

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const flushQueueScheduling = async () => {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
};

describe("BatchQueue batch concurrency", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test.each([
    ["default", {}, 10],
    ["single-slot", { batchConcurrency: 1 }, 1],
  ])("respects the %s batch concurrency limit", async (_, options, limit) => {
    jest.useFakeTimers();
    const batches = Array.from({ length: limit + 1 }, deferred);
    const taskFn = jest.fn(([id]) => batches[id].promise);
    const queue = createBatchQueue(taskFn, { batchSize: 1, ...options });
    const tasks = batches.map((_, id) => queue.addTask(String(id)));
    const expected = batches.map((_, id) => [String(id), ""]);

    expect(taskFn).toHaveBeenCalledTimes(limit);
    jest.advanceTimersByTime(1000);
    expect(taskFn).toHaveBeenCalledTimes(limit);
    batches[0].resolve([["0", ""]]);
    await expect(tasks[0]).resolves.toEqual(expected[0]);
    jest.advanceTimersByTime(0);
    expect(taskFn).toHaveBeenCalledTimes(limit + 1);
    expect(taskFn.mock.calls[limit][0]).toEqual([String(limit)]);

    batches.slice(1).forEach((batch, i) => batch.resolve([[String(i + 1), ""]]));
    await expect(Promise.all(tasks)).resolves.toEqual(expected);
  });

  test("starts up to the configured number of batches", async () => {
    const batches = [deferred(), deferred(), deferred()];
    const taskFn = jest
      .fn()
      .mockImplementationOnce(() => batches[0].promise)
      .mockImplementationOnce(() => batches[1].promise)
      .mockImplementationOnce(() => batches[2].promise);
    const queue = createBatchQueue(taskFn, {
      batchSize: 1,
      batchConcurrency: 2,
    });

    const first = queue.addTask("first");
    const second = queue.addTask("second");
    const third = queue.addTask("third");

    expect(taskFn).toHaveBeenCalledTimes(2);
    batches[1].resolve([["二", ""]]);
    await expect(second).resolves.toEqual(["二", ""]);
    await flushQueueScheduling();
    expect(taskFn).toHaveBeenCalledTimes(3);

    batches[0].resolve([["一", ""]]);
    batches[2].resolve([["三", ""]]);
    await expect(first).resolves.toEqual(["一", ""]);
    await expect(third).resolves.toEqual(["三", ""]);
  });

  test("releases a concurrency slot when a batch fails", async () => {
    const batches = [deferred(), deferred()];
    const error = new Error("batch failed");
    const taskFn = jest
      .fn()
      .mockImplementationOnce(() => batches[0].promise)
      .mockImplementationOnce(() => batches[1].promise);
    const queue = createBatchQueue(taskFn, {
      batchSize: 1,
      batchConcurrency: 1,
    });

    const failed = queue.addTask("failed");
    const next = queue.addTask("next");

    batches[0].reject(error);
    try {
      await expect(failed).rejects.toThrow("batch failed");
    } finally {
      // Let the queued call start before Jest resets its mock for the next test.
      await flushQueueScheduling();
      batches[1].resolve([["继续", ""]]);
    }
    expect(taskFn).toHaveBeenCalledTimes(2);
    await expect(next).resolves.toEqual(["继续", ""]);
  });

  test("holds a slot until an async generator finishes", async () => {
    const generatorGate = deferred();
    const nextBatch = deferred();
    const taskFn = jest
      .fn()
      .mockImplementationOnce(async function* firstGenerator() {
        yield { id: 0, result: ["完成", ""] };
        await generatorGate.promise;
      })
      .mockImplementationOnce(() => nextBatch.promise);
    const queue = createBatchQueue(taskFn, {
      batchSize: 1,
      batchConcurrency: 1,
    });

    const first = queue.addTask("first");
    const second = queue.addTask("second");

    await expect(first).resolves.toEqual(["完成", ""]);
    expect(taskFn).toHaveBeenCalledTimes(1);

    generatorGate.resolve();
    await flushQueueScheduling();
    expect(taskFn).toHaveBeenCalledTimes(2);

    nextBatch.resolve([["下一批", ""]]);
    await expect(second).resolves.toEqual(["下一批", ""]);
  });

  test("waits for batchInterval when a batch is not full", async () => {
    jest.useFakeTimers();
    const taskFn = jest.fn().mockResolvedValue([["完成", ""]]);
    const queue = createBatchQueue(taskFn, {
      batchInterval: 100,
      batchSize: 2,
      batchConcurrency: 2,
    });

    const task = queue.addTask("only");
    jest.advanceTimersByTime(99);
    expect(taskFn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    await flushPromises();
    expect(taskFn).toHaveBeenCalledTimes(1);
    await expect(task).resolves.toEqual(["完成", ""]);
  });

  test("keeps task results isolated when concurrent batches finish out of order", async () => {
    const firstBatch = deferred();
    const secondBatch = deferred();
    const taskFn = jest
      .fn()
      .mockImplementationOnce(() => firstBatch.promise)
      .mockImplementationOnce(() => secondBatch.promise);
    const queue = createBatchQueue(taskFn, {
      batchSize: 2,
      batchConcurrency: 2,
    });

    const results = [
      queue.addTask("a"),
      queue.addTask("b"),
      queue.addTask("c"),
      queue.addTask("d"),
    ];
    expect(taskFn).toHaveBeenCalledTimes(2);

    secondBatch.resolve([
      ["C", ""],
      ["D", ""],
    ]);
    firstBatch.resolve([
      ["A", ""],
      ["B", ""],
    ]);

    await expect(Promise.all(results)).resolves.toEqual([
      ["A", ""],
      ["B", ""],
      ["C", ""],
      ["D", ""],
    ]);
  });
});
