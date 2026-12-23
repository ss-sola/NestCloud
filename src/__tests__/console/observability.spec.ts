// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { fetchObservability } from '../../../console/observability';

afterEach(() => vi.unstubAllGlobals());

it('监听和集中日志只使用同源控制台请求，权限不足时不向其他接口发送凭据', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', send);
  expect((await fetchObservability('/api/call-graph/start', { method: 'POST' })).status).toBe(403);
  expect(send).toHaveBeenCalledOnce();
  expect(String(send.mock.calls[0][0])).toBe(location.origin + '/public/api/call-graph/start');
  await expect(fetchObservability('https://example.invalid/api/trace-logs')).rejects.toThrow(
    '同源',
  );
  expect(send).toHaveBeenCalledOnce();
});
