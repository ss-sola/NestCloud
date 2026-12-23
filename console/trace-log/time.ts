import type { TraceDateRange } from './api.js';

export function dateWindow(range: TraceDateRange): { startAtMs?: number; endAtMs?: number } {
  if (!range.startDate || !range.endDate) return {};
  const start = new Date(range.startDate + 'T00:00:00');
  const end = new Date(range.endDate + 'T00:00:00');
  end.setDate(end.getDate() + 1);
  return { startAtMs: start.getTime(), endAtMs: end.getTime() };
}

export function today() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
}
