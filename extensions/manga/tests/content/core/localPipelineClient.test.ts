import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPipelineRecord } from '@shinobu/image-pipeline';
import type { ExtensionBrowserApi, ExtensionPort } from '../../../apps/extension/src/shared/extensionRuntime';
import {
  LOCAL_PIPELINE_CLIENT_PORT,
} from '../../../packages/image-pipeline/src/protocol/index';
import type { PipelineConfig } from '../../../packages/image-pipeline/src/types';

class FakePort implements ExtensionPort {
  readonly sent: unknown[] = [];
  readonly messageListeners: Array<(message: unknown, port: ExtensionPort) => void> = [];
  readonly disconnectListeners: Array<(port: ExtensionPort) => void> = [];
  disconnected = false;

  constructor(readonly name: string) {}

  postMessage(message: unknown): void {
    if (this.disconnected) throw new Error('port disconnected');
    this.sent.push(message);
  }

  disconnect(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    for (const listener of [...this.disconnectListeners]) listener(this);
  }

  onMessage = {
    addListener: (listener: (message: unknown, port: ExtensionPort) => void): void => {
      this.messageListeners.push(listener);
    },
    removeListener: (listener: (message: unknown, port: ExtensionPort) => void): void => {
      const index = this.messageListeners.indexOf(listener);
      if (index >= 0) this.messageListeners.splice(index, 1);
    },
  };

  onDisconnect = {
    addListener: (listener: (port: ExtensionPort) => void): void => {
      this.disconnectListeners.push(listener);
    },
    removeListener: (listener: (port: ExtensionPort) => void): void => {
      const index = this.disconnectListeners.indexOf(listener);
      if (index >= 0) this.disconnectListeners.splice(index, 1);
    },
  };

  emitMessage(message: unknown): void {
    for (const listener of [...this.messageListeners]) listener(message, this);
  }
}

class FakeFileReader {
  result: string | ArrayBuffer | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onload?.();
    }, () => this.onerror?.());
  }
}

const pipelineConfig: PipelineConfig = {
  sourceLang: 'ja',
  targetLang: 'zh-CN',
  translator: 'llm',
  llmProvider: 'openai',
  llmAuthMode: 'api_key',
  llmBaseUrl: 'https://example.invalid',
  llmModel: 'test-model',
  typesetDebug: false,
  eraseDebug: false,
  collectDebugLog: false,
  ocrEngine: 'paddleocr_v6_medium',
  processMode: 'erase',
};

const record = createPipelineRecord({
  image: { width: 1, height: 1 },
  ocr: [],
  ordered: [],
}, { strategy: 'source-native' });

async function completePipelineRun(
  runLocalPipeline: typeof import('../../../apps/extension/src/content/core/translation/localPipelineClient').runLocalPipeline,
  client: FakePort,
  beforeReady?: () => void,
): Promise<void> {
  const resultPromise = runLocalPipeline(
    new File([Uint8Array.of(1)], 'source.png', { type: 'image/png', lastModified: 1 }),
    pipelineConfig,
    () => undefined,
  );
  const prepare = client.sent.find((message) => (
    (message as { type?: string }).type === 'prepare'
  )) as { jobId: string } | undefined;
  expect(prepare).toBeDefined();
  const jobId = prepare!.jobId;
  beforeReady?.();
  client.emitMessage({ type: 'ready', jobId });
  await vi.waitFor(() => expect(client.sent).toContainEqual({ type: 'input-complete', jobId }));
  client.emitMessage({
    type: 'result-meta',
    jobId,
    status: 'completed',
    result: { contentType: 'image/png', chunkCount: 1, totalChars: 4 },
    summary: {
      image: { width: 1, height: 1 },
      detectedRegionCount: 0,
      stageTimings: [],
      runtimeStages: [],
    },
    record,
  });
  client.emitMessage({ type: 'result-chunk', jobId, artifact: 'result', index: 0, data: 'AQ==' });
  client.emitMessage({ type: 'complete', jobId });
  await resultPromise;
}

describe('runLocalPipeline', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('FileReader', FakeFileReader);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens one client Port per completed pipeline job', async () => {
    const clients = [
      new FakePort(LOCAL_PIPELINE_CLIENT_PORT),
      new FakePort(LOCAL_PIPELINE_CLIENT_PORT),
    ];
    const connectionNames: string[] = [];
    const api: ExtensionBrowserApi = {
      runtime: {
        getURL: (path) => `moz-extension://test/${path}`,
        connect: ({ name } = {}) => {
          connectionNames.push(name ?? '');
          const client = clients.shift();
          if (!client) throw new Error('unexpected client connection');
          return client;
        },
      },
    };
    vi.stubGlobal('chrome', api);
    const { runLocalPipeline } = await import('../../../apps/extension/src/content/core/translation/localPipelineClient');
    const firstClient = clients[0]!;
    await completePipelineRun(runLocalPipeline, firstClient);
    const secondClient = clients[0]!;
    await completePipelineRun(runLocalPipeline, secondClient);

    expect(connectionNames).toEqual([
      LOCAL_PIPELINE_CLIENT_PORT,
      LOCAL_PIPELINE_CLIENT_PORT,
    ]);
    expect(firstClient.disconnected).toBe(true);
    expect(secondClient.disconnected).toBe(true);
  });

  it('settles cancellation immediately and does not upload after a late file encode', async () => {
    const client = new FakePort(LOCAL_PIPELINE_CLIENT_PORT);
    vi.stubGlobal('chrome', { runtime: { connect: () => client } });
    let reader!: { result: string; onload?: () => void };
    vi.stubGlobal('FileReader', class {
      result = ''; onload?: () => void;
      readAsDataURL() { reader = this; }
    });
    const { runLocalPipeline } = await import('../../../apps/extension/src/content/core/translation/localPipelineClient');
    const controller = new AbortController();
    const result = runLocalPipeline(new File(['x'], 'page.png'), pipelineConfig, () => undefined, { signal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({ code: 'TASK_CANCELLED' });
    const { jobId } = client.sent[0] as { jobId: string };
    client.emitMessage({ type: 'ready', jobId });
    controller.abort('page changed');
    await rejected;
    reader.result = 'data:image/png;base64,eA=='; reader.onload?.();
    await Promise.resolve();
    expect(client.disconnected).toBe(true);
    expect(client.sent).toContainEqual(expect.objectContaining({ type: 'cancel', jobId }));
    expect(client.sent).not.toContainEqual(expect.objectContaining({ type: 'start' }));
  });

  it('reports a startup error when the host never acknowledges preparation', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakePort(LOCAL_PIPELINE_CLIENT_PORT);
      vi.stubGlobal('chrome', { runtime: { connect: () => client } });
      const { runLocalPipeline } = await import('../../../apps/extension/src/content/core/translation/localPipelineClient');
      const result = runLocalPipeline(new File(['x'], 'page.png'), pipelineConfig, () => undefined);
      const rejected = expect(result).rejects.toMatchObject({ code: 'PIPELINE_HOST_CREATE_FAILED' });
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(client.disconnected).toBe(true);
      expect(client.sent).toContainEqual(expect.objectContaining({ type: 'cancel' }));
    } finally { vi.useRealTimers(); }
  });


  it('can run through a background-owned connector without runtime.connect to itself', async () => {
    vi.stubGlobal('chrome', undefined);
    vi.stubGlobal('browser', undefined);
    const client = new FakePort(LOCAL_PIPELINE_CLIENT_PORT);
    const { createLocalPipelineClient } = await import('../../../apps/extension/src/shared/localPipelineClient');
    const connect = vi.fn(() => client);
    await completePipelineRun(createLocalPipelineClient(connect), client);
    expect(connect).toHaveBeenCalledOnce();
    expect(client.disconnected).toBe(true);
  });

});
