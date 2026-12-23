import type { TraceLogEntry, TraceLogScope } from '../api.js';
import type { TraceCallNode } from './traceLogPresentation.js';

export interface TraceViewOptions {
  traceId: string;
  entries: TraceLogEntry[];
  range?: TraceLogScope;
  job?: string;
  truncated: boolean;
  incompleteStructure: boolean;
  initialView?: 'graph' | 'waterfall';
  detail(entryId: string, signal: AbortSignal): Promise<{ message: string }>;
}

export interface TraceView {
  setMinimum(minimum: number): void;
  destroy(): void;
}

export interface TraceViewContext {
  roots: TraceCallNode[];
  numbers: ReadonlyMap<string, number>;
  detail: TraceViewOptions['detail'];
  minimum: number;
}

/** 日志字段可能包含任意输入，始终通过文本节点展示。 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  value?: string | number,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value !== undefined) element.textContent = String(value);
  return element;
}

export function button(label: string, onClick: () => void, className = 'nct-btn') {
  const control = el('button', className, label);
  control.type = 'button';
  control.addEventListener('click', onClick);
  return control;
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hour12: false,
});
export function formatTraceLogTime(timestampNs: string) {
  const ms = Number(BigInt(timestampNs) / 1_000_000n);
  return Math.abs(ms) <= 8_640_000_000_000_000 ? timeFormat.format(ms) : '未知时间';
}

const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
export function formatDuration(ms?: number) {
  return typeof ms === 'number' && Number.isFinite(ms) ? decimal.format(ms) + ' ms' : '—';
}
