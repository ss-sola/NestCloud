// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { renderRegistryDashboard } from '../../../console/registry/registry-ui';
import { initServiceMonitorUI } from '../../../console/registry/service-monitor';

const service = '订单 + 结算';
vi.mock('../../../console/registry/registry-data.js', () => ({
  registryOverview: null,
  registryServices: [{ name: '订单 + 结算', instanceCount: 1, health: 'healthy', groups: [] }],
  registryQuery: { group: '' },
  registryAudits: [],
  selectedServiceName: '',
  getSelectedService: () => null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('服务行显示可直接定位的监控和调用图链接，监控页只展示目标服务的真实状态', async () => {
  document.body.innerHTML = new DOMParser().parseFromString(
    readFileSync('public/index.html', 'utf8'),
    'text/html',
  ).body.innerHTML;
  document.querySelector('.main-content')!.innerHTML = readFileSync(
    'public/html/registry-center.html',
    'utf8',
  );
  renderRegistryDashboard();
  const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('.registry-row-actions a'));
  expect(links.map((link) => link.textContent)).toEqual(['服务监控', '接口调用图']);
  expect(links.map((link) => link.hash.split('?')[0])).toEqual(['#monitor', '#call-graph']);
  for (const link of links)
    expect(new URLSearchParams(link.hash.split('?')[1]).get('service')).toBe(service);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        code: 200,
        data: {
          enabled: true,
          storage: 'memory',
          intervalMs: 10000,
          list: [
            { name: 'other', host: 'localhost', port: 3200, status: 'pending' },
            { name: service, host: 'localhost', port: 3210, status: 'unmonitored' },
          ],
        },
      }),
    ),
  );
  const dispose = await initServiceMonitorUI(service);
  try {
    const tbody = document.querySelector('[data-monitor-body]')!;
    await vi.waitFor(() => expect(tbody.textContent).toContain('已注册，未接入监控'));
    expect(tbody.textContent).toContain(service);
    expect(tbody.textContent).not.toContain('other');
    expect(document.querySelector<HTMLSelectElement>('[data-monitor-service]')!.value).toBe(
      service,
    );
  } finally {
    dispose();
  }
});
