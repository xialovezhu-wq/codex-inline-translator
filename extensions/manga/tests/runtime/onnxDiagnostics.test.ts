import { afterEach, expect, it, vi } from 'vitest';
import type { InferenceSession } from 'onnxruntime-common';
import type { OnnxWorkerApi } from '@shinobu/model-runtime';

const { expose, create, env } = vi.hoisted(() => ({
  expose: vi.fn<(api: OnnxWorkerApi) => void>(),
  create: vi.fn(),
  env: { wasm: {}, versions: { web: 'test' }, logLevel: 'warning' },
}));
vi.mock('comlink', () => ({ expose }));
vi.mock('onnxruntime-web/all', () => ({ InferenceSession: { create }, env }));

afterEach(() => vi.unstubAllGlobals());

it('keeps normal ORT diagnostics quiet but delivers inference errors to the worker client', async () => {
  vi.stubGlobal('navigator', { hardwareConcurrency: 1, ml: {} });
  vi.stubGlobal('fetch', async () => ({ ok: true }));
  const run = vi.fn().mockRejectedValue(new Error('inference failed'));
  const opened = vi.fn();
  create.mockImplementation(async (url: string, options: InferenceSession.SessionOptions = {}) => {
    const ep = options.executionProviders?.[0];
    opened(url, typeof ep === 'string' ? ep : ep?.name, env.logLevel, options.logSeverityLevel);
    return { inputNames: [], outputNames: [], run, release: vi.fn() };
  });

  await import('@shinobu/model-runtime/worker');
  const [api] = expose.mock.calls[0];
  await api.init('/ort/');
  const handle = await api.createSession('detector', 'model.ort', ['wasm']);
  expect(opened).toHaveBeenCalledWith('model.ort', 'wasm', 'error', 3);
  await expect(api.runInference(handle.sessionId, {})).resolves.toMatchObject({ error: 'inference failed' });

  await api.probeRuntime('probe.ort');
  expect(opened).toHaveBeenCalledWith('probe.ort', 'wasm', 'error', 3);
  expect(opened).toHaveBeenCalledWith('probe.ort', 'webnn', 'error', 3);
  await api.disposeAll();
});
