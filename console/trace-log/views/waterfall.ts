import { callName, statusTag, TraceDetails } from './details.js';
import {
  button,
  el,
  formatDuration,
  formatTraceLogTime,
  type TraceView,
  type TraceViewContext,
} from './dom.js';
import { buildTraceCallView, traceCallStatus, type TraceCallNode } from './traceLogPresentation.js';

interface TimelineRow {
  node: TraceCallNode;
  depth: number;
  at: number;
  duration?: number;
  name: string;
  kind: string;
}

export function timeline(roots: TraceCallNode[]) {
  const stack = [...roots].reverse().map((node) => ({ node, depth: 0 }));
  const rows: TimelineRow[] = [];
  let start = Infinity;
  let end = -Infinity;
  let longest: TimelineRow | undefined;
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    const fields = node.row.parsed.fields;
    const elapsed = fields?.durationMs;
    const duration =
      typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined;
    const at = node.row.hasStartTime
      ? fields!.startedAtMs!
      : Number(BigInt(node.row.entry.timestampNs) / 1_000_000n) - (duration ?? 0);
    const kind = typeof fields?.kind === 'string' ? fields.kind : 'http';
    const row = { node, depth, at, duration, name: callName(node), kind };
    rows.push(row);
    start = Math.min(start, at);
    end = Math.max(end, at + (duration ?? 0));
    if (depth > 0 && !node.children.length && duration && duration > (longest?.duration ?? 0))
      longest = row;
    for (let i = node.children.length - 1; i >= 0; i--)
      stack.push({ node: node.children[i], depth: depth + 1 });
  }
  return { rows, start, total: Math.max(0, end - start), longest };
}

export function expandedRows(rows: TimelineRow[], collapsed: ReadonlySet<string>) {
  if (!collapsed.size) return rows;
  let hiddenDepth = Infinity;
  return rows.filter((row) => {
    if (row.depth > hiddenDepth) return false;
    hiddenDepth = collapsed.has(row.node.id) ? row.depth : Infinity;
    return true;
  });
}

// 固定行高和少量缓冲行让长链路按可见区域绘制，正常选择仅更新行状态。
const ROW_HEIGHT = 42;
const OVERSCAN = 5;
const divisions = 5;
export class TraceWaterfall implements TraceView {
  private readonly root = el('div', 'nct-waterfall');
  private readonly chart = el('div', 'nct-chart');
  private readonly list = el('div', 'nct-rows');
  private readonly inspector = el('section', 'nct-inspector');
  private readonly empty = el('p', 'nct-feedback', '没有符合筛选条件的调用');
  private readonly expand = button('收起全部', () => this.toggleAll());
  private readonly collapsed = new Set<string>();
  private readonly original: ReturnType<typeof timeline>;
  private filtered: ReturnType<typeof timeline>;
  private visible: TimelineRow[] = [];
  private selected?: TimelineRow;
  private readonly details: TraceDetails;
  private readonly context: TraceViewContext;
  private readonly resize?: ResizeObserver;
  private frame = 0;
  private first = -1;
  private last = -1;

  constructor(host: HTMLElement, context: TraceViewContext) {
    this.context = context;
    this.details = new TraceDetails(context.detail);
    this.original = this.filtered = timeline(context.roots);
    const { rows, total, start } = this.original;
    const header = el('header', 'nct-stat-heading');
    header.append(
      el('strong', '', rows[0].name),
      statusTag(rows[0].node),
      el('time', '', formatTraceLogTime(String(BigInt(Math.floor(start)) * 1_000_000n))),
      el('b', '', '总耗时 ' + formatDuration(total)),
      this.expand,
    );
    const axis = el('div', 'nct-axis');
    const marks = el('div', 'nct-ticks');
    for (let i = 0; i <= divisions; i++) {
      const tick = el('span', '', formatDuration((total * i) / divisions));
      tick.style.left = (100 * i) / divisions + '%';
      marks.append(tick);
    }
    axis.append(el('span', '', '调用名称'), el('span', '', '耗时'), marks);
    this.list.style.setProperty('--nct-line-height', ROW_HEIGHT + 'px');
    this.empty.setAttribute('role', 'status');
    this.chart.tabIndex = 0;
    this.chart.setAttribute('aria-label', '调用耗时瀑布图');
    this.chart.append(axis, this.list);
    this.root.append(header, this.empty, this.chart, this.inspector);
    host.append(this.root);
    this.chart.addEventListener('scroll', this.schedulePaint);
    if (typeof ResizeObserver === 'function') {
      this.resize = new ResizeObserver(this.schedulePaint);
      this.resize.observe(this.chart);
    }
    this.setMinimum(context.minimum);
  }

  setMinimum(minimum: number) {
    this.filtered =
      minimum > 0
        ? timeline(
            buildTraceCallView(this.context.roots, new Set(), minimum, this.context.numbers).roots,
          )
        : this.original;
    this.collapsed.clear();
    this.chart.scrollTop = 0;
    this.refresh();
  }

  private toggleAll() {
    if (this.collapsed.size) this.collapsed.clear();
    else
      for (const { node } of this.filtered.rows)
        if (node.children.length) this.collapsed.add(node.id);
    this.refresh();
  }

  private refresh(parent?: TimelineRow) {
    const { rows, longest } = this.filtered;
    this.visible = expandedRows(rows, this.collapsed);
    this.empty.hidden = Boolean(rows.length);
    this.chart.hidden = !rows.length;
    this.expand.textContent = this.collapsed.size ? '展开全部' : '收起全部';
    this.expand.disabled = !rows.some((row) => row.node.children.length);
    const active =
      this.visible.find((row) => row.node.id === this.selected?.node.id) ??
      parent ??
      (longest && this.visible.includes(longest) ? longest : this.visible[0]);
    this.list.style.height = this.visible.length * ROW_HEIGHT + 'px';
    this.first = -1;
    this.select(active);
    this.paint();
  }

  private schedulePaint = () => {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint();
    });
  };

  private paint() {
    const first = Math.max(0, Math.floor(this.chart.scrollTop / ROW_HEIGHT) - OVERSCAN);
    const end = Math.min(
      this.visible.length,
      first + Math.ceil((this.chart.clientHeight || 420) / ROW_HEIGHT) + 2 * OVERSCAN,
    );
    if (this.first === first && this.last === end) return;
    this.first = first;
    this.last = end;
    const fragment = document.createDocumentFragment();
    const scale = this.original.total || 1;
    for (let i = first; i < end; i++) {
      const row = this.visible[i];
      const { node, depth, at, duration, name, kind } = row;
      const line = el('div', 'nct-line');
      line.style.top = i * ROW_HEIGHT + 'px';
      line.dataset.kind = kind;
      line.dataset.row = String(i);
      line.dataset.selected = String(this.selected === row);
      line.dataset.longest = String(this.filtered.longest === row);
      line.dataset.failed = String(
        traceCallStatus(node.row.parsed, node.row.entry.level) === 'failed',
      );
      const label = el('div', 'nct-line-label');
      label.style.paddingLeft = Math.min(depth, 10) * 14 + 'px';
      if (node.children.length) {
        const open = !this.collapsed.has(node.id);
        const toggle = button(
          open ? '⌄' : '›',
          () => {
            if (open) this.collapsed.add(node.id);
            else this.collapsed.delete(node.id);
            this.refresh(row);
            this.list
              .querySelector<HTMLButtonElement>('[data-row="' + i + '"] .nct-fold')
              ?.focus({ preventScroll: true });
          },
          'nct-fold',
        );
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', (open ? '收起 ' : '展开 ') + name);
        label.append(toggle);
      } else label.append(el('span', 'nct-indent'));
      const nameButton = button(name, () => this.select(row), 'nct-line-name');
      nameButton.title = name;
      label.append(nameButton, el('small', '', kind.toUpperCase()));
      if (row === this.filtered.longest) label.append(el('em', '', '最慢叶节点'));
      const track = button('', () => this.select(row), 'nct-track');
      track.setAttribute('aria-label', '查看 ' + name + ' 耗时');
      track.title =
        name +
        ' · 开始偏移 ' +
        formatDuration(at - this.original.start) +
        ' · 耗时 ' +
        formatDuration(duration);
      const bar = el('i');
      bar.style.left = 'min(calc(100% - 3px), ' + ((at - this.original.start) / scale) * 100 + '%)';
      bar.style.width = ((duration ?? 0) / scale) * 100 + '%';
      track.append(bar);
      line.append(label, el('span', '', formatDuration(duration)), track);
      fragment.append(line);
    }
    this.list.replaceChildren(fragment);
  }

  private select(row?: TimelineRow) {
    this.inspector.hidden = !row;
    if (this.selected === row) return;
    const previous = this.selected;
    this.selected = row;
    for (const line of this.list.children) {
      if (line instanceof HTMLElement)
        line.dataset.selected = String(this.visible[Number(line.dataset.row)] === row);
    }
    if (!row) {
      this.details.destroy();
      this.inspector.replaceChildren();
      return;
    }
    if (previous?.node.id === row.node.id) return;
    const { node, duration, name, at } = row;
    const { start, total } = this.original;
    const header = el('header', 'nct-stat-heading');
    header.append(el('strong', '', name), statusTag(node), el('span', '', node.row.entry.service));
    const stats = el('dl', 'nct-facts nct-metrics');
    for (const [label, value] of [
      ['开始偏移', formatDuration(at - start)],
      ['执行耗时', formatDuration(duration)],
      [
        '占总耗时',
        total && duration !== undefined ? ((100 * duration) / total).toFixed(1) + '%' : '—',
      ],
    ]) {
      const stat = el('div');
      stat.append(el('dt', '', label), el('dd', '', value));
      stats.append(stat);
    }
    const content = el('div');
    this.inspector.replaceChildren(header, stats, content);
    this.details.show(content, node, true);
  }

  destroy() {
    this.resize?.disconnect();
    cancelAnimationFrame(this.frame);
    this.chart.removeEventListener('scroll', this.schedulePaint);
    this.details.destroy();
    this.root.remove();
  }
}
