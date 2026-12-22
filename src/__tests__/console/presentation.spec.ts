// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';

const shell = new DOMParser().parseFromString(
  readFileSync('public/index.html', 'utf8'),
  'text/html',
);
const localStyles = Array.from(
  shell.querySelectorAll<HTMLLinkElement>('link[href^="./css/"]'),
  (link) => readFileSync('public/' + link.getAttribute('href')!, 'utf8'),
);
const pages = [
  ['registry', 'registry-center.html'],
  ['monitor', ''],
  ['config', 'config-file.html'],
  ['trace-log', 'trace-log.html'],
  ['call-graph', 'call-graph.html'],
] as const;

beforeEach(() => {
  document.body.innerHTML = shell.body.innerHTML;
  const style = document.createElement('style');
  style.textContent = localStyles.join('\n');
  document.head.appendChild(style);
});
afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
});

function mount(file: string) {
  const main = document.querySelector<HTMLElement>('main.main-content')!;
  if (file) main.innerHTML = readFileSync('public/html/' + file, 'utf8');
  else
    main.append(
      document
        .querySelector<HTMLTemplateElement>('#serviceMonitorTemplate')!
        .content.cloneNode(true),
    );
  return main;
}

it.each(pages)('菜单 %s 与实际页面、表单引用和共享图标一致', (hash, file) => {
  const main = mount(file);
  const link = document.querySelector<HTMLAnchorElement>('nav a[href="#' + hash + '"]')!;
  expect(main.querySelectorAll('h1')).toHaveLength(1);
  const heading = main.querySelector('h1')!;
  expect(heading.textContent?.trim()).toBe(link.getAttribute('aria-label'));
  expect(getComputedStyle(heading).fontSize).toBe(
    getComputedStyle(document.documentElement).getPropertyValue('--nc-title').trim(),
  );
  expect(getComputedStyle(heading).fontWeight).toBe('700');
  const ids = Array.from(document.querySelectorAll('[id]'), (el) => el.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const label of main.querySelectorAll<HTMLLabelElement>('label[for]')) {
    expect(document.getElementById(label.htmlFor)).not.toBeNull();
  }
  for (const icon of document.querySelectorAll('svg use')) {
    const id = icon.getAttribute('href')!;
    expect(document.querySelector(id)?.tagName).toBe('symbol');
    expect(icon.closest('svg')?.getAttribute('aria-hidden')).toBe('true');
  }
});

it('配置管理把页码与翻页操作放在一起，保留三项实际统计', () => {
  const main = mount('config-file.html');
  expect(main.querySelectorAll('.nc-summary dd')).toHaveLength(3);
  expect(
    main.querySelector('#pageSummary')?.closest('nav')?.querySelector('#pagination'),
  ).toBeTruthy();
  expect(main.querySelector('header #addBtn')).toBeTruthy();
});

it('注册中心保留八项指标与当前服务的实例操作区域', () => {
  const main = mount('registry-center.html');
  expect(main.querySelectorAll('.registry-overview-grid dd')).toHaveLength(4);
  expect(main.querySelectorAll('.registry-totals dd')).toHaveLength(4);
  expect(main.querySelector('header #registryRefreshStatus')).toBeTruthy();
  expect(main.querySelector('.registry-table-wrap #registryInstanceTableBody')).toBeTruthy();
});
