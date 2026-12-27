import { afterEach, expect, it, vi } from 'vitest';
import { callCodex, handleCodexMessage } from '../../apps/extension/src/codex/bridge';

type WorkerRequest = { action: string; args: Parameters<typeof handleCodexMessage>[0] };

afterEach(() => { vi.unstubAllGlobals(); });

function installWorker() {
  const page = 'https://reader.example/页?id=4&lang=en';
  const query = vi.fn(async () => [{ url: page + '#section' }]);
  const request = vi.fn(async () => Response.json({
    enabled: true,
    excludedPages: [{ scope: 'page', url: new URL(page).href }],
  }));
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('chrome', {
    tabs: { query },
    runtime: {
      sendNativeMessage(_host: string, _input: unknown, reply: (connection: { origin: string }) => void) {
        reply({ origin: 'https://bridge.invalid' });
      },
      sendMessage(message: WorkerRequest, reply: (result: unknown) => void) {
        // A resident worker accepts bare state and forwards args, not the flat path.
        if (message.action !== 'CODEX_LOCAL' || message.args?.path !== 'state') {
          return reply({ ok: false, error: 'Unsupported worker request' });
        }
        void handleCodexMessage(message.args).then(reply);
      },
    },
  });

  return { query, request };
}

it('keeps per-page state compatible across the popup, worker dispatch and local GET', async () => {
  const { query, request } = installWorker();
  const tab = await callCodex('active-page');
  const state = await callCodex('state?pageUrl=' + encodeURIComponent(tab.url));
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ active: true, currentWindow: true }));
  expect(request).toHaveBeenCalledExactlyOnceWith('https://bridge.invalid/v1/state',
    expect.objectContaining({ method: 'GET' }));
  expect(state).toMatchObject({ globalEnabled: true, pageBlocked: true, enabled: false });
});

it('rejects unknown commands in the current worker before reaching the local service', async () => {
  const { request } = installWorker();
  expect(await handleCodexMessage({ path: 'unknown' })).toMatchObject({ ok: false });
  expect(request).not.toHaveBeenCalled();
});
