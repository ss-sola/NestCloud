import { splitByJob, type TraceLogEntry, type TraceLogScope, type TraceSource } from './api.js';
import { jobLabel } from './tables.js';
import { button, el } from './views/dom.js';
import { mountTraceViews } from './views/main.js';
import { downloadTraceLog } from './views/traceLogExport.js';

interface TraceRequest {
  source: TraceSource;
  traceId: string;
  scope: TraceLogScope;
  initialView: 'graph' | 'waterfall';
  returnLabel: string;
  fileName?: string;
}

/** 列表仅隐藏，详情退出时保留已应用的筛选、翻页与慢请求展开位置。 */
export class TraceDetail {
  private readonly listing: HTMLElement[];
  private readonly detail: HTMLElement;
  private readonly actions: HTMLElement;
  private readonly host: HTMLElement;
  private readonly back: HTMLButtonElement;
  private readonly meta: HTMLElement;
  private readonly traceId: HTMLElement;
  private readonly warning: HTMLElement;
  private readonly exportButton: HTMLButtonElement;
  private request?: AbortController;
  private dispose?: () => void;
  private returnFocus?: HTMLElement;

  constructor(root: HTMLElement) {
    this.listing = Array.from(
      root.querySelectorAll<HTMLElement>('[data-tabs],[data-actions],[data-main]'),
    );
    this.detail = root.querySelector<HTMLElement>('[data-detail]')!;
    this.host = root.querySelector<HTMLElement>('[data-views]')!;
    this.actions = root.querySelector<HTMLElement>('[data-detail-actions]')!;
    this.back = root.querySelector<HTMLButtonElement>('[data-back]')!;
    this.meta = root.querySelector<HTMLElement>('[data-trace-meta]')!;
    this.traceId = root.querySelector<HTMLElement>('[data-trace-id]')!;
    this.warning = root.querySelector<HTMLElement>('[data-trace-warning]')!;
    this.exportButton = root.querySelector<HTMLButtonElement>('[data-export]')!;
    this.back.onclick = () => this.hide();
  }

  private hide() {
    this.destroy();
    this.detail.hidden = this.actions.hidden = true;
    for (const section of this.listing) section.hidden = false;
    this.returnFocus?.focus({ preventScroll: true });
  }

  destroy() {
    this.request?.abort();
    this.dispose?.();
    this.dispose = undefined;
    this.exportButton.onclick = null;
    this.host.replaceChildren();
  }

  async open(input: TraceRequest) {
    this.destroy();
    const { source, traceId, scope, initialView } = input;
    this.request = new AbortController();
    const { signal } = this.request;
    if (this.detail.hidden && document.activeElement instanceof HTMLElement)
      this.returnFocus = document.activeElement;
    for (const section of this.listing) section.hidden = true;
    this.actions.hidden = this.detail.hidden = false;
    this.back.textContent = input.returnLabel;
    this.back.focus({ preventScroll: true });
    this.traceId.textContent = traceId;
    this.meta.replaceChildren();
    this.exportButton.hidden = this.warning.hidden = true;
    const feedback = el('p', 'nctl-box nctl-feedback', '正在加载调用链…');
    feedback.setAttribute('role', 'status');
    this.host.append(feedback);
    try {
      const result = await source.query(traceId, scope, signal);
      if (signal.aborted) return;
      if (!result.list.length) {
        feedback.textContent = input.fileName
          ? '文件中未找到匹配日志'
          : scope.startDate
            ? '所选日期内未找到匹配日志'
            : '最近 24 小时内未找到匹配日志';
        return;
      }
      if (result.truncated || result.incompleteStructure) {
        this.warning.hidden = false;
        this.warning.textContent = result.incompleteStructure
          ? '部分调用记录未能加载，请返回重新查询。'
          : '日志超过单页上限，已自动加载并合并全部分页。';
      }

      const groups = splitByJob(result.list);
      const showGroup = (job: string, entries: TraceLogEntry[]) => {
        this.dispose?.();
        const range = { ...scope, job };
        const sourceLabel = input.fileName && !job ? input.fileName : jobLabel(job);
        this.meta.replaceChildren(
          el('span', 'nctl-job-name', sourceLabel),
          el('span', '', entries.length + ' 条日志'),
        );
        if (groups.size > 1)
          this.meta.append(button('切换来源', chooseSource, 'btn btn-sm btn-link'));
        this.exportButton.hidden = false;
        this.exportButton.onclick = () =>
          downloadTraceLog({ ...result, traceId, range, job: sourceLabel, list: entries });
        this.dispose = mountTraceViews(this.host, {
          traceId,
          entries,
          job,
          range,
          initialView,
          truncated: result.truncated,
          incompleteStructure: result.incompleteStructure,
          detail: (entryId, detailSignal) =>
            source.detail({ traceId, entryId, scope: range }, detailSignal),
        });
      };
      const chooseSource = () => {
        this.dispose?.();
        this.dispose = undefined;
        this.exportButton.hidden = true;
        this.exportButton.onclick = null;
        this.meta.replaceChildren();
        const chooser = el('section', 'nctl-box nctl-picker');
        chooser.append(el('h2', '', '多个来源包含此 traceId，请选择要查看的链路'));
        for (const [job, entries] of groups) {
          const choice = button('', () => showGroup(job, entries), 'nctl-choice');
          choice.append(
            el('strong', '', jobLabel(job)),
            el('span', '', entries.length + ' 条日志'),
          );
          chooser.append(choice);
        }
        this.host.replaceChildren(chooser);
      };
      if (groups.size > 1) chooseSource();
      else showGroup(result.list[0].job ?? '', result.list);
    } catch (error) {
      if (signal.aborted) return;
      this.exportButton.hidden = true;
      feedback.setAttribute('role', 'alert');
      feedback.classList.add('nctl-error');
      feedback.textContent = error instanceof Error ? error.message : '链路读取失败。';
      feedback.append(
        button('重试', () => void this.open(input), 'btn btn-sm btn-outline-secondary ms-2'),
      );
      this.host.replaceChildren(feedback);
    }
  }
}
