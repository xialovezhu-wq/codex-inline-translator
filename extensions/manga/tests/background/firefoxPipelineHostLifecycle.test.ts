import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { PipelineArtifacts } from '../../packages/image-pipeline/src/types';
import * as pipeline from '@shinobu/image-pipeline';
import { createTextTranslator, type TextTranslator } from '@shinobu/text-translation';
import type { PipelineHostDependencies } from '../../apps/extension/src/offscreen/pipelineHost';
import type { ModelRuntime } from '@shinobu/model-runtime';

const mocks = vi.hoisted(() => ({
  runPipeline: vi.fn(),
  disposeAllModelSessions: vi.fn(async () => undefined),
}));

vi.mock('../../packages/image-pipeline/src/pipeline/orchestrator', () => ({
  runPipeline: mocks.runPipeline,
  PipelineStageError: class PipelineStageError extends Error {},
}));

vi.mock('../../packages/model-runtime/src/runtime/modelRegistry', () => ({
  disposeAllModelSessions: mocks.disposeAllModelSessions,
}));

import { FirefoxPipelineHostLifecycle } from '../../apps/extension/src/background/localPipeline/firefoxPipelineHostLifecycle';
import { PipelineHostBroker } from '../../apps/extension/src/background/localPipeline/offscreenBroker';
import type { ExtensionBrowserApi, ExtensionPort } from '../../apps/extension/src/shared/extensionRuntime';
import { createLocalExtensionPortPair } from '../../apps/extension/src/shared/localExtensionPort';
import {
  isLocalPipelineHostMessage,
  LOCAL_PIPELINE_CLIENT_PORT,
  type LocalPipelineHostMessage,
} from '@shinobu/image-pipeline/protocol';

function artifacts(): PipelineArtifacts {
  return {
    original: { naturalWidth: 1, naturalHeight: 1 } as PipelineArtifacts['original'],
    detectedRegions: [],
    stageRegions: {
      detected: [],
      ocr: [],
      merged: [],
      ordered: [],
    },
    detectionCanvas: {} as PipelineArtifacts['detectionCanvas'],
    ocrCanvas: {} as PipelineArtifacts['ocrCanvas'],
    segmentationCanvas: null,
    cleanedCanvas: {} as PipelineArtifacts['cleanedCanvas'],
    resultCanvas: {} as PipelineArtifacts['resultCanvas'],
    debugOriginalCanvas: null,
    typesetDebugLog: null,
    translationDebug: null,
    ocrDebug: null,
    ocrPostFilterDebug: null,
    runtimeStages: [],
    stageTimings: [],
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function transferImageJob(client: ExtensionPort, jobId: string): void {
  client.postMessage({
    type: 'start',
    jobId,
    file: {
      name: `${jobId}.png`,
      type: 'image/png',
      size: 1,
      lastModified: 1,
    },
    config: {
      sourceLang: 'ja',
      targetLang: 'zh-CN',
      translator: 'llm',
      llmProvider: 'deepseek',
      llmAuthMode: 'api_key',
      llmBaseUrl: 'https://api.deepseek.com/',
      llmModel: 'deepseek-v4-flash',
      typesetDebug: false,
      eraseDebug: false,
      collectDebugLog: true,
      ocrEngine: 'paddleocr_v6_medium',
      processMode: 'translate',
    },
    input: { chunkCount: 1, totalChars: 4 },
  });
  client.postMessage({
    type: 'input-chunk',
    jobId,
    index: 0,
    data: 'AQ==',
  });
  client.postMessage({ type: 'input-complete', jobId });
}

function createHarness(overrides: Partial<PipelineHostDependencies> = {}) {
  const connect = vi.fn(() => {
    throw new Error('Firefox does not deliver runtime.connect to the same context');
  });
  const sendMessage = vi.fn(() => {
    throw new Error('Firefox excludes the sending frame from runtime.onMessage');
  });
  const api: ExtensionBrowserApi = {
    runtime: {
      connect,
      sendMessage,
      getURL: (path) => `moz-extension://test/${path}`,
      onConnect: { addListener: () => undefined },
    },
  };
  vi.stubGlobal('chrome', api);
  const diagnostics = { emit: vi.fn(), emitAsync: vi.fn(async () => true) };
  const lifecycle = new FirefoxPipelineHostLifecycle({
    modelRuntime: {
      readModel: vi.fn(),
      getSession: vi.fn(),
      run: vi.fn(),
      runImage: vi.fn(),
      readTextResource: vi.fn(),
      releaseSession: vi.fn(async () => undefined),
      dispose: mocks.disposeAllModelSessions,
    } satisfies ModelRuntime,
    // Synthetic one-byte inputs and canvases still use real chunking and Blob codecs.
    readImageDimensions: async () => ({ width: 1, height: 1 }),
    platform: {
      createCanvas: vi.fn(),
      createImage: vi.fn(),
      createImageData: vi.fn(),
      loadImage: vi.fn(),
      registerFont: vi.fn(),
      waitForFonts: vi.fn(),
      encodeCanvasToPng: () => new Blob(['result'], { type: 'image/png' }),
    },
    diagnostics,
    ...overrides,
  });
  const broker = new PipelineHostBroker(api, lifecycle);
  const clients: ExtensionPort[] = [];
  const completed = vi.fn();
  onTestFinished(async () => {
    try {
      for (const client of clients) client.disconnect();
      await lifecycle.closeHost();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  function openJob(jobId: string) {
    const [brokerPort, client] = createLocalExtensionPortPair(LOCAL_PIPELINE_CLIENT_PORT);
    clients.push(client);
    const messages: LocalPipelineHostMessage[] = [];
    const ready = deferred();
    const complete = deferred();
    // Subscribe before prepare. The first host import can outlast a polling timeout.
    const failure = new Promise<never>((_, reject) => {
      client.onMessage.addListener((frame) => {
        if (!isLocalPipelineHostMessage(frame) || !('jobId' in frame) || frame.jobId !== jobId) {
          reject(new Error(`Unexpected frame for ${jobId}: ${JSON.stringify(frame)}`));
          return;
        }
        messages.push(frame);
        if (frame.type === 'error') {
          const { code, message, cause } = frame.error;
          reject(new Error(`${jobId}: ${code}: ${message}`, { cause }));
        }
        if (frame.type === 'ready') ready.resolve();
        if (frame.type === 'complete') {
          completed(jobId);
          complete.resolve();
        }
      });
    });
    broker.handlePort(brokerPort);
    return {
      messages,
      disconnect: () => client.disconnect(),
      async prepare(diagnosticRunId?: string) {
        client.postMessage({ type: 'prepare', jobId, diagnosticRunId });
        await Promise.race([ready.promise, failure]);
        expect(messages).toContainEqual({ type: 'ready', jobId });
      },
      async run() {
        transferImageJob(client, jobId);
        await Promise.race([complete.promise, failure]);
        expect(messages).toContainEqual({ type: 'complete', jobId });
        expect(messages).not.toContainEqual(expect.objectContaining({ type: 'error' }));
      },
    };
  }

  return { broker, openJob, completed, diagnostics, connect, sendMessage };
}

describe('FirefoxPipelineHostLifecycle', () => {
  beforeEach(() => {
    mocks.runPipeline.mockReset();
    mocks.disposeAllModelSessions.mockClear();
  });

  it('connects the broker to the in-page host without a runtime self-connection', async () => {
    const { openJob, connect } = createHarness();
    await openJob('firefox-job').prepare();
    expect(connect).not.toHaveBeenCalled();
  });

  it('closes and recreates the in-page host with a new lifecycle instance id', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { openJob, broker } = createHarness({ idleTimeoutMs: 100 });
    const first = openJob('first-generation');
    await first.prepare();
    const firstHostInstanceId = broker.getLifecycleSnapshot().hostInstanceId;
    expect(firstHostInstanceId).toMatch(/^pipeline-host-/);
    first.disconnect();

    await vi.advanceTimersByTimeAsync(99);
    expect(broker.getLifecycleSnapshot()).toMatchObject({
      hostInstanceId: firstHostInstanceId, hostReady: true, ownerCount: 0,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.disposeAllModelSessions).toHaveBeenCalledOnce();
    expect(broker.getLifecycleSnapshot()).toMatchObject({
      hostInstanceId: null, lastClosedHostInstanceId: firstHostInstanceId, hostReady: false,
    });

    await openJob('second-generation').prepare();
    const next = broker.getLifecycleSnapshot();
    expect(next.hostReady).toBe(true);
    expect(next.hostInstanceId).toMatch(/^pipeline-host-/);
    expect(next.hostInstanceId).not.toBe(firstHostInstanceId);
  });

  it('uses the injected translator and its in-process transport without messaging itself', async () => {
    const requestChatCompletion = vi.fn(async () => ({
      choices: [{ message: { content: JSON.stringify({
        regions: [{ id: 'region-1', translation: 'translated' }],
      }) } }],
    }));
    const translatePlain = vi.fn();
    const textTranslatorFactory = vi.fn(() => createTextTranslator({
      transport: { requestChatCompletion, translatePlain },
    }));
    const { openJob, diagnostics, sendMessage, connect } = createHarness({ textTranslatorFactory });
    mocks.runPipeline.mockImplementation(async (
      _file,
      config: pipeline.PipelineConfig,
      _progress,
      { textTranslator, signal }: { textTranslator: TextTranslator; signal: AbortSignal },
    ) => {
      const region = {
        id: 'region-1', sourceText: 'source', translatedText: '', direction: 'h' as const,
        box: { x: 0, y: 0, width: 1, height: 1 },
      };
      const { regions } = await textTranslator.translateRegions({
        regions: [region], config, signal, onPartial: vi.fn(),
      });
      const output = artifacts();
      output.stageRegions.ocr = [region];
      output.stageRegions.ordered = regions;
      output.detectedRegions = regions;
      return output;
    });

    const job = openJob('firefox-translate');
    await job.prepare('run-firefox-translate');
    await job.run();
    expect(textTranslatorFactory).toHaveBeenCalledOnce();
    expect(requestChatCompletion).toHaveBeenCalledOnce();
    expect(translatePlain).not.toHaveBeenCalled();
    expect(job.messages.find(frame => frame.type === 'result-meta')).toMatchObject({
      jobId: 'firefox-translate',
      status: 'completed',
      record: {
        translations: [{ id: 'region-1', sourceText: 'source', translatedText: 'translated' }],
      },
    });
    expect(job.messages).toContainEqual({
      type: 'result-chunk', jobId: 'firefox-translate', artifact: 'result', index: 0, data: 'cmVzdWx0',
    });
    expect(diagnostics.emit).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-firefox-translate',
      source: { context: 'pipeline-host', module: 'pipelineHost.ts' },
      category: 'pipeline.stage',
      data: expect.objectContaining({ jobId: 'firefox-translate', resultBytes: 6 }),
    }));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('waits for host cleanup before admitting the next image', async () => {
    const { openJob, broker, completed } = createHarness();
    const cleanupStarted = deferred();
    const releaseCleanup = deferred();
    const cleanupFinished = vi.fn();
    const createPipeline = pipeline.createImagePipeline;
    // The real runtime is frozen. Delay only its first disposal, preserving run and whenIdle.
    vi.spyOn(pipeline, 'createImagePipeline').mockImplementationOnce((dependencies) => {
      const runtime = createPipeline(dependencies);
      return {
        ...runtime,
        async dispose(reason) {
          cleanupStarted.resolve();
          await releaseCleanup.promise;
          await runtime.dispose(reason);
          cleanupFinished();
        },
      };
    });
    mocks.runPipeline.mockImplementation(async () => artifacts());
    const first = openJob('first-image');
    const second = openJob('second-image');
    await Promise.all([first.prepare(), second.prepare()]);
    const finished = Promise.all([first.run(), second.run()]);
    try {
      await Promise.race([cleanupStarted.promise, finished]);
      expect(mocks.runPipeline).toHaveBeenCalledOnce();
      expect(completed).not.toHaveBeenCalled();
      expect(second.messages).toContainEqual({ type: 'queued', jobId: 'second-image', position: 1 });
      expect(broker.getLifecycleSnapshot()).toMatchObject({
        activeJobIds: ['first-image'], queuedJobCount: 1,
      });
    } finally {
      releaseCleanup.resolve();
    }

    await finished;
    expect(cleanupFinished).toHaveBeenCalledOnce();
    expect(cleanupFinished).toHaveBeenCalledBefore(completed);
    expect(completed.mock.calls).toEqual([['first-image'], ['second-image']]);
    expect(mocks.runPipeline.mock.calls.map(([file]) => file.name)).toEqual([
      'first-image.png', 'second-image.png',
    ]);
    expect(broker.getLifecycleSnapshot()).toMatchObject({
      jobCount: 0, ownerCount: 0, activeJobCount: 0, queuedJobCount: 0,
    });
  });
});
