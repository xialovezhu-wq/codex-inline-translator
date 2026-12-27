import { vi } from 'vitest';

type Message = (message: unknown, sender: object, reply: (data: unknown) => void) => void;
type Route = (path: string, body: unknown, signal?: AbortSignal | null) => Promise<unknown>;

// Install before importing the background: the downloader captures fetch at construction.
export function imageJobHttp(imageUrl: string, route: Route, gate?: Promise<void>) {
  const origin = 'https://bridge.invalid';
  const messages = vi.fn<(listener: Message) => void>();
  const suspend = vi.fn<(listener: () => void) => void>();
  vi.stubGlobal('chrome', { runtime: {
    onMessage: { addListener: messages }, onSuspend: { addListener: suspend },
    sendNativeMessage: (_app: string, _request: unknown, reply: (data: unknown) => void) =>
      reply({ origin, token: 'fixture' }),
  } });
  let sequence = 0;
  const download = vi.fn(async () => {
    const version = ++sequence;
    await gate;
    // Distinct response bytes expose accidentally shared results even for the same URL.
    return new Response(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, version), {
      headers: { 'Content-Type': 'image/png' },
    });
  });
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === imageUrl) return download();
    if (!url.startsWith(origin + '/v1/')) throw new Error('Unexpected request');
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
    return Response.json(await route(url.slice((origin + '/v1/').length), body, options.signal));
  });
  return {
    download,
    send(message: unknown, reply: (data: unknown) => void) {
      for (const [receive] of messages.mock.calls) receive(message, {}, reply);
    },
    stop() { for (const [stop] of suspend.mock.calls) stop(); },
  };
}
