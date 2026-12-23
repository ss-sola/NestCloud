import { button, el, type TraceViewOptions, type TraceView } from './dom.js';
import {
  buildTraceCallTree,
  listUncollectedTargets,
  numberTraceCalls,
} from './traceLogPresentation.js';
import { TraceDiagram } from './diagram.js';
import { TraceWaterfall } from './waterfall.js';

export type { TraceViewOptions } from './dom.js';

export function mountTraceViews(host: HTMLElement, options: TraceViewOptions): () => void {
  const roots = buildTraceCallTree(options.entries);
  const numbers = numberTraceCalls(roots);
  const section = el('section', 'nct-views');
  section.setAttribute('aria-label', '链路详情');
  const toolbar = el('div', 'nct-view-tools');
  const tabs = el('nav', 'nct-tabs');
  tabs.setAttribute('aria-label', '链路视图');
  const panel = el('div', 'nct-panel');
  let active: 'graph' | 'waterfall' | undefined;
  let view: TraceView | undefined;
  let minimum = 0;
  let frame = 0;
  const excluded = new Set<string>();

  const diagram = button('调用图', () => show('graph'));
  const waterfall = button('瀑布图', () => show('waterfall'));
  tabs.append(diagram, waterfall);

  const filter = el('label', 'nct-duration');
  const input = el('input', 'form-control form-control-sm');
  input.type = 'number';
  input.inputMode = 'decimal';
  input.step = 'any';
  input.min = '0';
  input.placeholder = '0';
  const clear = button('清除', () => {
    input.value = '';
    updateMinimum();
    input.focus();
  });
  clear.setAttribute('aria-label', '清除耗时筛选');
  clear.disabled = true;
  function updateMinimum() {
    const next = Math.max(0, input.valueAsNumber || 0);
    clear.disabled = !input.value;
    if (minimum === next) return;
    minimum = next;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => view?.setMinimum(minimum));
  }
  input.addEventListener('input', updateMinimum);
  input.addEventListener('change', () => {
    if (!input.validity.valid) input.value = '';
    updateMinimum();
  });
  filter.append('最低耗时', input, 'ms');

  const fullscreen = button('全屏', () =>
    setFullscreen(!section.classList.contains('nct-fullscreen')),
  );
  fullscreen.setAttribute('aria-pressed', 'false');
  function setFullscreen(on: boolean) {
    section.classList.toggle('nct-fullscreen', on);
    fullscreen.textContent = on ? '退出全屏' : '全屏';
    fullscreen.setAttribute('aria-pressed', String(on));
  }
  function onKey(event: KeyboardEvent) {
    if (
      event.key === 'Escape' &&
      !event.defaultPrevented &&
      !section.querySelector('dialog[open]')
    ) {
      setFullscreen(false);
    }
  }
  document.addEventListener('keydown', onKey);
  toolbar.append(tabs, filter, clear, fullscreen);
  section.append(toolbar);
  const missing = listUncollectedTargets(options.entries);
  if (missing.length) {
    const text =
      options.incompleteStructure || options.truncated
        ? '当前结果未包含对应实例的日志。'
        : '查询结果中暂无对应实例日志。';
    section.append(el('p', 'nct-feedback', '网关转发目标 ' + missing.join('、') + '。' + text));
  }
  if (roots.some((node) => node.missingParent)) {
    section.append(el('p', 'nct-feedback', '部分调用缺少父节点，已单独显示。'));
  }
  section.append(panel);
  host.replaceChildren(section);

  function show(mode: 'graph' | 'waterfall') {
    if (mode === active) return;
    cancelAnimationFrame(frame);
    view?.destroy();
    panel.replaceChildren();
    active = mode;
    diagram.setAttribute('aria-pressed', String(mode === 'graph'));
    waterfall.setAttribute('aria-pressed', String(mode === 'waterfall'));
    if (!roots.length) {
      panel.append(el('p', 'nct-feedback', '未找到匹配日志。'));
      return;
    }
    const context = { roots, numbers, minimum, detail: options.detail };
    view =
      mode === 'graph'
        ? new TraceDiagram(panel, context, excluded)
        : new TraceWaterfall(panel, context);
  }
  show(options.initialView ?? 'graph');
  return () => {
    cancelAnimationFrame(frame);
    document.removeEventListener('keydown', onKey);
    view?.destroy();
    section.remove();
  };
}
