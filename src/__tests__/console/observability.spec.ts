// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchObservability } from '../../../console/observability';

const api = '/api/call-graph/start';
const html = readFileSync('public/index.html', 'utf8');
const denied = () =>
  new Response(null, { status: 403, headers: { 'X-Probe-Authorization': 'required' } });
const request = vi.fn<typeof fetch>();
const dialog = () => document.querySelector<HTMLDialogElement>('#probeAuth')!;
const field = () => document.querySelector<HTMLInputElement>('#probeAuthToken')!;

function submit(value: string) {
  field().value = value;
  document
    .querySelector('#probeAuthForm')!
    .dispatchEvent(new Event('submit', { cancelable: true }));
}

beforeEach(() => {
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  dialog().showModal = function () {
    this.open = true;
  };
  dialog().close = function () {
    this.open = false;
  };
  request.mockReset();
  vi.stubGlobal('fetch', request);
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('并发探针请求共用一次验证，拒绝后可以重试。令牌只发送到授权接口', async () => {
  let authorized = false;
  const keys: string[] = [];
  request.mockImplementation(async (url, init) => {
    const headers = new Headers(init?.headers);
    const key = headers.get('X-Call-Graph-Token');
    if (String(url).endsWith('/public/api/observability/probe-session')) {
      keys.push(key!);
      authorized = key === 'test-valid';
      return new Response(null, { status: authorized ? 204 : 403 });
    }
    expect(key).toBeNull();
    return authorized ? new Response(null, { status: 201 }) : denied();
  });
  const start = fetchObservability(api, { method: 'POST' });
  const events = fetchObservability('/api/call-graph/events');
  await vi.waitFor(() => expect(dialog().open).toBe(true));
  submit('test-invalid');
  await vi.waitFor(() => expect(field().getAttribute('aria-invalid')).toBe('true'));
  expect(field().value).toBe('');
  submit('test-valid');
  expect((await start).status).toBe(201);
  expect((await events).status).toBe(201);
  expect(keys).toEqual(['test-invalid', 'test-valid']);
  expect(request).toHaveBeenCalledTimes(6);
  expect(dialog().open).toBe(false);
  expect(field().value).toBe('');
});

it.each(['cancel', 'navigate'])(
  '取消或切换页面时清除探针令牌且不执行启动操作 (%s)',
  async (reason) => {
    request.mockResolvedValue(denied());
    const task = fetchObservability(api, { method: 'POST' });
    await vi.waitFor(() => expect(dialog().open).toBe(true));
    field().value = 'discard-on-close';
    if (reason === 'cancel') document.querySelector<HTMLButtonElement>('#probeAuthCancel')!.click();
    else window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect((await task).status).toBe(403);
    expect(field().value).toBe('');
    expect(dialog().open).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  },
);

it('普通权限拒绝不弹出探针验证框，外域地址无法发出请求', async () => {
  request.mockResolvedValue(new Response(null, { status: 403 }));
  expect((await fetchObservability('/api/trace-logs/sources')).status).toBe(403);
  await expect(fetchObservability('https://example.invalid/api/call-graph/start')).rejects.toThrow(
    '同源',
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(dialog().open).toBe(false);
});
