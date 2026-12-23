// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindSourcePicker } from '../../../console/trace-log/source-picker';

const html = readFileSync('public/html/trace-log.html', 'utf8');
let lifetime: AbortController;
let picker: ReturnType<typeof bindSourcePicker>;
let input: HTMLInputElement;
let panel: HTMLElement;
const labels = () => [...panel.querySelectorAll<HTMLElement>('[role="option"]')];
const button = (action: 'toggle' | 'clear') =>
  document.querySelector<HTMLButtonElement>('[data-job-' + action + ']')!;
function type(value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
function key(key: string, composing = false) {
  const event = new KeyboardEvent('keydown', {
    key,
    isComposing: composing,
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(event);
  return event.defaultPrevented;
}
beforeEach(() => {
  document.body.innerHTML = html;
  input = document.querySelector('[data-jobs]')!;
  panel = document.querySelector('[data-job-popup]')!;
  lifetime = new AbortController();
  picker = bindSourcePicker(document.body, lifetime.signal);
  picker.setSources(['研发 / API', '服务中心', '日志源三', '服务中心', '']);
});
afterEach(() => {
  lifetime.abort();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('点击选中后收起并保留焦点，再次展开能看到全部来源以及选中的项', () => {
  expect(button('clear').hidden).toBe(true);
  button('toggle').click();
  expect(panel.hidden).toBe(false);
  expect(input.getAttribute('aria-expanded')).toBe('true');
  expect(labels().map((x) => x.textContent)).toEqual(['研发 / API', '服务中心', '日志源三']);
  labels()[1].click();
  expect(picker.value).toBe('服务中心');
  expect(input.title).toBe('服务中心');
  expect(panel.hidden).toBe(true);
  expect(button('clear').hidden).toBe(false);
  expect(document.activeElement).toBe(input);
  input.click();
  expect(labels()).toHaveLength(3);
  expect(labels()[1].getAttribute('aria-selected')).toBe('true');
  button('clear').click();
  expect(picker.value).toBeUndefined();
  expect(input.title).toContain('选择或输入');
  expect(labels().some((x) => x.getAttribute('aria-selected') === 'true')).toBe(false);
  expect(button('clear').hidden).toBe(true);
  expect(labels()).toHaveLength(3);
  button('toggle').click();
  expect(input.getAttribute('aria-expanded')).toBe('false');
});

it('本地模糊筛选只影响建议，方向键不会改写输入，回车确认时保留原名', () => {
  type('api');
  expect(labels().map((item) => item.textContent)).toEqual(['研发 / API']);
  expect(key('ArrowDown')).toBe(true);
  expect(input.value).toBe('api');
  expect(input.getAttribute('aria-activedescendant')).toBe(labels()[0].id);
  expect(key('Enter', true)).toBe(false);
  expect(input.value).toBe('api');
  expect(key('Enter')).toBe(true);
  expect(input.value).toBe('研发 / API');
  expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  expect(panel.hidden).toBe(true);
  expect(key('Enter')).toBe(false);
  type(' 手填 / 研发 ');
  expect(labels()).toHaveLength(0);
  expect(panel.querySelector('[role=status]')?.textContent).toContain('未匹配');
  expect(key('Enter')).toBe(false);
  expect(picker.value).toBe(' 手填 / 研发 ');
});

it('方向键循环高亮，Esc、Tab、外部点击和表单重置都能正确退出', () => {
  key('ArrowUp');
  expect(labels().at(-1)?.hasAttribute('data-current')).toBe(true);
  key('ArrowDown');
  expect(labels()[0].hasAttribute('data-current')).toBe(true);
  type('输入的项目');
  expect(key('Escape')).toBe(true);
  expect(panel.hidden).toBe(true);
  expect(picker.value).toBe('输入的项目');
  input.click();
  expect(key('Tab')).toBe(false);
  expect(panel.hidden).toBe(true);
  input.click();
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  expect(panel.hidden).toBe(true);
  input.click();
  picker.reset();
  expect(panel.hidden).toBe(true);
  expect(button('clear').hidden).toBe(true);
  expect(picker.value).toBeUndefined();
});

it('异步刷新保留新输入，特殊来源作为文本渲染，失败时不清空手填值', () => {
  input.click();
  picker.loading();
  expect(labels()).toHaveLength(0);
  expect(panel.querySelector('[role=status]')?.textContent).toContain('读取');
  type('研发');
  picker.setSources(['<img src=x>研发', 'other']);
  expect(input.value).toBe('研发');
  expect(labels().map((item) => item.textContent)).toEqual(['<img src=x>研发']);
  expect(panel.querySelector('img')).toBeNull();
  picker.loading();
  picker.setSources([], false);
  expect(picker.value).toBe('研发');
});

it('窄屏底部在输入上方显示，下拉框右边保持在视口内', () => {
  vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(240, 596, 122, 36));
  vi.stubGlobal('innerWidth', 375);
  vi.stubGlobal('innerHeight', 650);
  Object.defineProperties(panel, { scrollHeight: { value: 152 }, offsetHeight: { value: 154 } });
  try {
    input.click();
    expect(parseFloat(panel.style.top) + panel.offsetHeight).toBeLessThan(596);
    expect(parseFloat(panel.style.left) + parseFloat(panel.style.width)).toBeLessThanOrEqual(365);
    expect(parseFloat(panel.style.width)).toBeGreaterThan(122);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('输入框滚出视口时关闭浮层，不遮挡其他筛选项', () => {
  const rect = vi
    .spyOn(input, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(24, 110, 210, 36));
  input.click();
  expect(panel.hidden).toBe(false);
  rect.mockReturnValue(new DOMRect(24, -100, 210, 36));
  window.dispatchEvent(new Event('scroll'));
  expect(panel.hidden).toBe(true);
  expect(input.getAttribute('aria-expanded')).toBe('false');
});
