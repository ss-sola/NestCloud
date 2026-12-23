import type { TraceDateRange } from './api.js';
import { today } from './time.js';
import { el } from './views/dom.js';

const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
const monthFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

function shift(value: string, days: number, months = 0) {
  const date = new Date(value + 'T00:00:00Z');
  const current = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months + 1, 0);
  date.setUTCDate(Math.min(current, date.getUTCDate()) + days);
  return date.toISOString().slice(0, 10);
}
function weekDay(value: string) {
  return (new Date(value + 'T00:00:00Z').getUTCDay() + 6) % 7;
}
function orderRange(first: string, second: string) {
  return first <= second
    ? { startDate: first, endDate: second }
    : { startDate: second, endDate: first };
}

export function bindCalendar(root: HTMLElement, signal: AbortSignal, onChange: () => void) {
  const trigger = root.querySelector<HTMLButtonElement>('[data-date]')!;
  const panel = root.querySelector<HTMLElement>('[data-calendar]')!;
  const monthLabel = root.querySelector<HTMLElement>('[data-month]')!;
  const days = root.querySelector<HTMLElement>('[data-days]')!;
  const hint = root.querySelector<HTMLElement>('[data-date-hint]')!;
  const next = root.querySelector<HTMLButtonElement>('[data-next]')!;
  const previous = root.querySelector<HTMLButtonElement>('[data-prev]')!;
  const clear = root.querySelector<HTMLButtonElement>('[data-clear-date]')!;
  let value: TraceDateRange = {};
  let cursor = today();
  let pending: string | undefined;
  let local = false;

  function close(restore = true) {
    panel.hidden = true;
    pending = undefined;
    trigger.setAttribute('aria-expanded', 'false');
    if (restore) trigger.focus({ preventScroll: true });
  }
  function update(nextValue: TraceDateRange) {
    value = nextValue;
    trigger.textContent =
      value.startDate && value.endDate
        ? value.startDate + ' 至 ' + value.endDate
        : local
          ? '文件全部日期'
          : '最近 24 小时';
  }
  function position() {
    if (panel.hidden) return;
    const rect = trigger.getBoundingClientRect();
    const height = panel.offsetHeight;
    const below = rect.bottom + 6;
    const top =
      below + height > window.innerHeight - 10 && rect.top >= height + 16
        ? rect.top - height - 6
        : below;
    panel.style.top = Math.max(10, Math.min(top, window.innerHeight - height - 10)) + 'px';
    panel.style.left =
      Math.max(10, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 10)) + 'px';
  }
  function paint(hover?: string) {
    const { startDate, endDate } = pending ? orderRange(pending, hover ?? pending) : value;
    for (const cell of days.querySelectorAll<HTMLButtonElement>('button')) {
      const day = cell.dataset.day!;
      cell.classList.toggle(
        'nctl-in-range',
        Boolean(startDate && endDate && day >= startDate && day <= endDate),
      );
      const endpoint = day === startDate || day === endDate;
      cell.setAttribute('aria-pressed', String(endpoint));
    }
  }
  function render(focus = true) {
    const month = cursor.slice(0, 7) + '-01';
    const last = today();
    const first = shift(month, -weekDay(month));
    monthLabel.textContent = monthFormat.format(new Date(month + 'T00:00:00Z'));
    next.disabled = month.slice(0, 7) === last.slice(0, 7);
    previous.disabled = month <= '1970-01-01';
    clear.hidden = !value.startDate && !pending;
    hint.textContent = pending ? '选择结束日期' : '选择开始日期';
    const cells = Array.from({ length: 42 }, (_, i) => {
      const day = shift(first, i);
      const cell = el('button', '', Number(day.slice(-2)));
      cell.type = 'button';
      cell.dataset.day = day;
      cell.setAttribute('aria-label', day);
      if (day === last) cell.setAttribute('aria-current', 'date');
      cell.classList.toggle('nctl-outside', day.slice(0, 7) !== month.slice(0, 7));
      cell.disabled = day > last || day < '1970-01-01';
      cell.tabIndex = day === cursor ? 0 : -1;
      cell.onpointerenter = () => {
        if (pending && !cell.disabled) paint(day);
      };
      cell.onclick = () => {
        if (!pending) {
          pending = day;
          cursor = day;
          render();
          return;
        }
        update(orderRange(pending, day));
        close();
        onChange();
      };
      return cell;
    });
    days.replaceChildren(...cells);
    paint(cursor);
    position();
    if (focus) cells.find((cell) => cell.tabIndex === 0)?.focus({ preventScroll: true });
  }
  function move(to: string) {
    cursor = to > today() ? today() : to < '1970-01-01' ? '1970-01-01' : to;
    render();
  }
  trigger.onclick = () => {
    if (!panel.hidden) {
      close();
      return;
    }
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    move(value.endDate ?? today());
  };
  previous.onclick = () => move(shift(cursor, 0, -1));
  next.onclick = () => move(shift(cursor, 0, 1));
  clear.onclick = () => {
    update({});
    close();
    onChange();
  };
  panel.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    const day = (event.target as HTMLElement).dataset.day;
    if (!day) return;
    let destination: string;
    if (Object.hasOwn(offsets, event.key)) destination = shift(day, offsets[event.key]);
    else if (event.key === 'Home') destination = shift(day, -weekDay(day));
    else if (event.key === 'End') destination = shift(day, 6 - weekDay(day));
    else if (event.key === 'PageUp' || event.key === 'PageDown')
      destination = shift(day, 0, (event.key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1));
    else return;
    event.preventDefault();
    move(destination);
  };
  function outside(event: Event) {
    if (
      !panel.hidden &&
      event.target instanceof Node &&
      !trigger.contains(event.target) &&
      !panel.contains(event.target)
    )
      close(false);
  }
  document.addEventListener('pointerdown', outside, { signal });
  document.addEventListener('focusin', outside, { signal });
  window.addEventListener('resize', position, { signal });
  window.addEventListener('scroll', position, { capture: true, signal });
  return {
    get range() {
      return value;
    },
    reset(files: boolean) {
      local = files;
      update({});
      close(false);
    },
    close: () => close(false),
  };
}
