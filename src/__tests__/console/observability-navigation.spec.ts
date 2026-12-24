// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  registry: vi.fn(),
  trace: vi.fn(),
  graph: vi.fn(),
  monitor: vi.fn(),
  config: vi.fn(),
}));
vi.mock('../../../console/config/main.js', () => ({ initConfigUI: calls.config }));
vi.mock('../../../console/registry/main.js', () => ({ initRegistryUI: calls.registry }));
vi.mock('../../../console/registry/service-monitor.js', () => ({
  initServiceMonitorUI: calls.monitor,
}));
vi.mock('../../../console/trace-log/main.js', () => ({ initTraceLogUI: calls.trace }));
vi.mock('../../../console/call-graph/main.js', () => ({ initCallGraphUI: calls.graph }));

function go(hash: string) {
  window.history.replaceState(null, '', '/public/' + hash);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

it('入口支持直达和回退，快速跳转和旧页面加载失败都不覆盖最后选择的菜单', async () => {
  const html = readFileSync('public/index.html', 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  window.history.replaceState(null, '', '/public/#trace-log');
  const stopTrace = vi.fn();
  const stopRegistry = vi.fn();
  calls.trace.mockResolvedValue(stopTrace);
  calls.registry.mockResolvedValue(stopRegistry);
  let fail!: (error: Error) => void;
  calls.graph.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  );
  await vi.importActual('../../../console/main.ts');
  document.dispatchEvent(new Event('DOMContentLoaded'));
  await vi.waitFor(() => expect(calls.trace).toHaveBeenCalledOnce());
  expect(document.title).toContain('集中日志');
  go('#call-graph');
  await vi.waitFor(() => expect(calls.graph).toHaveBeenCalledOnce());
  expect(stopTrace).toHaveBeenCalledOnce();
  go('#config');
  go('');
  fail(new Error('page unavailable'));
  await vi.waitFor(() => expect(calls.registry).toHaveBeenCalledOnce());
  expect(calls.config).not.toHaveBeenCalled();
  expect(document.querySelectorAll('a[aria-current="page"]')).toHaveLength(1);
  expect(document.querySelector('a[aria-current="page"]')?.id).toBe('serverMenu');
  expect(document.querySelector('.alert-danger')).toBeNull();
  go('#call-graph');
  await vi.waitFor(() => expect(calls.graph).toHaveBeenCalledTimes(2));
  expect(stopRegistry).toHaveBeenCalledOnce();
  expect(document.title).toContain('接口调用图');

  go('#monitor?service=' + encodeURIComponent('订单 + 结算'));
  await vi.waitFor(() => expect(calls.monitor).toHaveBeenLastCalledWith('订单 + 结算'));
  go('#monitor?service=product-service');
  await vi.waitFor(() => expect(calls.monitor).toHaveBeenLastCalledWith('product-service'));
  go('#call-graph?service=product-service');
  await vi.waitFor(() => expect(calls.graph).toHaveBeenLastCalledWith('product-service'));
  expect(document.title).toContain('接口调用图');

  const toggle = document.querySelector<HTMLButtonElement>('#sidebarToggle')!;
  const sidebar = document.querySelector('.sidebar')!;
  toggle.click();
  expect(document.body.classList.contains('sidebar-collapsed')).toBe(true);
  const width = window.innerWidth;
  window.innerWidth = 390;
  window.dispatchEvent(new Event('resize'));
  expect(document.body.classList.contains('sidebar-collapsed')).toBe(false);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  toggle.click();
  expect(sidebar.classList.contains('active')).toBe(true);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(sidebar.classList.contains('active')).toBe(false);
  expect(document.activeElement).toBe(toggle);
  toggle.click();
  document
    .querySelector('.main-content')!
    .dispatchEvent(new Event('pointerdown', { bubbles: true }));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  toggle.click();
  go('#trace-log');
  await vi.waitFor(() => expect(calls.trace).toHaveBeenCalledTimes(2));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  window.innerWidth = width;
  window.dispatchEvent(new Event('resize'));
  expect(document.body.classList.contains('sidebar-collapsed')).toBe(true);
});
