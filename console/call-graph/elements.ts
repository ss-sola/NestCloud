import type { Activity, RecordedRequest } from './apiCallTrace.js';
import type { MethodNode } from './types.js';

export function methodSource(node: MethodNode, compact = false) {
  const file = compact ? node.file.split(/[\\/]/).at(-1) : node.file;
  const kind = node.kind === 'queue' ? '队列提交' : node.kind === 'worker' ? '异步任务执行' : '';
  const location = file ? file + (node.line > 0 ? ':' + node.line : '') : '';
  return [node.service, kind, location].filter(Boolean).join(' · ');
}

/** 仅用原进程上报的开始时间估算已执行时长，结束后以事件中的 durationMs 为准。 */
export function runningTime(startedAt: number | undefined, now: number) {
  if (!startedAt || !Number.isFinite(startedAt) || startedAt > now) return '';
  return '≈' + ((now - startedAt) / 1000).toFixed(1) + ' s';
}

/** 连接中断不等于收到了 HTTP 响应，不能从接收时间推算结束时间或响应码。 */
export function httpStatus(
  request: RecordedRequest | undefined,
  interrupted: boolean,
): {
  state: Activity['state'] | 'idle';
  label: string;
  status?: number;
  durationMs?: number;
} {
  if (!request) return { state: 'idle', label: '待采集' };
  const end = request.end;
  if (!end)
    return interrupted
      ? { state: 'incomplete', label: '未完成' }
      : { state: 'running', label: '执行中' };
  if (end.incomplete) return { state: 'incomplete', label: '连接中断 · 结束时间未知' };
  const { durationMs, status } = end;
  if (end.aborted) return { state: 'incomplete', label: '请求已中断', durationMs };
  if (status === undefined) return { state: 'incomplete', label: '未记录响应状态', durationMs };
  return {
    state: status >= 400 ? 'error' : 'completed',
    label: status >= 400 ? '异常' : '已返回',
    status,
    durationMs,
  };
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text?: string,
): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}

export function button(text: string, run: () => void, label?: string) {
  const item = element('button', '', text);
  item.type = 'button';
  if (label) item.setAttribute('aria-label', label);
  item.onclick = run;
  return item;
}

export function toggle(label: string, checked: boolean, change: (checked: boolean) => void) {
  const control = element('label', 'cg-toggle');
  const input = element('input', 'form-check-input');
  input.type = 'checkbox';
  input.setAttribute('role', 'switch');
  input.checked = checked;
  input.onchange = () => change(input.checked);
  const caption = element('span', '', label);
  control.append(input, caption);
  return { control, input, caption };
}

export function updateText(item: Element, text: string) {
  if (item.textContent !== text) item.textContent = text;
}
