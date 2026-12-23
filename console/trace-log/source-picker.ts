import { el } from './views/dom.js';

const edge = 10;
const gap = 6;
const maxHeight = 268;

/** 输入值用于精确查询。键盘光标仅控制候选高亮，确认选择前不改写输入。 */
export function bindSourcePicker(root: HTMLElement, signal: AbortSignal) {
  const field = root.querySelector<HTMLElement>('[data-job-picker]')!;
  const input = field.querySelector<HTMLInputElement>('[data-jobs]')!;
  const clear = field.querySelector<HTMLButtonElement>('[data-job-clear]')!;
  const toggle = field.querySelector<HTMLButtonElement>('[data-job-toggle]')!;
  const popup = field.querySelector<HTMLElement>('[data-job-popup]')!;
  const list = field.querySelector<HTMLElement>('[data-job-options]')!;
  const note = field.querySelector<HTMLElement>('[data-job-note]')!;
  const hint = input.title;
  let labels = new Set<string>();
  let matches: string[] = [];
  let cursor = -1;
  let filtering = false;
  let loading = false;
  let previous: string | undefined;

  function position() {
    if (popup.hidden) return;
    const rect = input.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const left = viewport?.offsetLeft ?? 0;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    if (rect.height && (rect.bottom <= top || rect.top >= top + height)) {
      close();
      return;
    }
    const panelWidth = Math.min(width - 2 * edge, Math.max(rect.width, 240));
    popup.style.width = panelWidth + 'px';
    popup.style.left =
      Math.max(left + edge, Math.min(rect.left, left + width - panelWidth - edge)) + 'px';
    const above = rect.top - top - edge - gap;
    const below = top + height - rect.bottom - gap - edge;
    const up = below < Math.min(maxHeight, popup.scrollHeight + 2) && above > below;
    popup.style.maxHeight = Math.max(0, Math.min(maxHeight, up ? above : below)) + 'px';
    popup.style.top = (up ? rect.top - gap - popup.offsetHeight : rect.bottom + gap) + 'px';
  }

  function highlight(index: number) {
    list.children[cursor]?.removeAttribute('data-current');
    cursor = index;
    const option = list.children[index];
    if (!option) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    option.setAttribute('data-current', '');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView?.({ block: 'nearest' });
  }

  function syncInput() {
    input.title = input.value || hint;
    clear.hidden = !input.value;
  }

  function render() {
    const query = filtering ? input.value.toLowerCase() : '';
    matches = loading
      ? []
      : Array.from(labels).filter((label) => label.toLowerCase().includes(query));
    highlight(-1);
    const fragment = document.createDocumentFragment();
    for (const [index, name] of matches.entries()) {
      const option = el('div', 'nctl-source-option', name);
      option.id = list.id + '-' + index;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(name === input.value));
      option.dataset.index = String(index);
      fragment.append(option);
    }
    list.replaceChildren(fragment);
    list.setAttribute('aria-busy', String(loading));
    note.hidden = matches.length > 0;
    note.textContent = note.hidden
      ? ''
      : loading
        ? '正在读取来源…'
        : query
          ? '未匹配到来源，可直接按输入内容查询'
          : '当前范围内没有可选来源';
    syncInput();
    popup.scrollTop = 0;
    if (popup.hidden) return;
    position();
    const selected = matches.indexOf(input.value);
    if (selected >= 0) list.children[selected].scrollIntoView?.({ block: 'nearest' });
  }

  function expand(active: boolean) {
    popup.hidden = !active;
    input.setAttribute('aria-expanded', String(active));
    toggle.setAttribute('aria-expanded', String(active));
    toggle.setAttribute('aria-label', active ? '收起日志来源' : '展开日志来源');
  }
  function open(filter = false) {
    filtering = filter;
    expand(true);
    render();
  }
  function close() {
    if (popup.hidden) return;
    highlight(-1);
    expand(false);
  }
  function choose(index: number) {
    if (matches[index] === undefined) return;
    input.value = matches[index];
    previous = undefined;
    syncInput();
    close();
    input.focus({ preventScroll: true });
    input.setSelectionRange(0, 0);
  }

  input.onclick = () => {
    if (popup.hidden) open();
  };
  input.oninput = () => {
    previous = undefined;
    open(true);
  };
  input.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && !popup.hidden) {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      close();
    } else if (event.key === 'Enter' && !popup.hidden && cursor >= 0) {
      event.preventDefault();
      choose(cursor);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (popup.hidden) open();
      if (!matches.length) return;
      const current = cursor < 0 ? matches.indexOf(input.value) : cursor;
      const forwards = event.key === 'ArrowDown';
      const index =
        current < 0
          ? forwards
            ? 0
            : matches.length - 1
          : (current + (forwards ? 1 : -1) + matches.length) % matches.length;
      highlight(index);
    }
  };
  // 操作候选项或图标时将输入焦点留在文本框，避免 blur 抢先收起列表。
  field.onmousedown = (event) => {
    if (event.target instanceof Element && event.target.closest('button, [role=option]'))
      event.preventDefault();
  };
  list.onclick = (event) => {
    const option =
      event.target instanceof Element ? event.target.closest<HTMLElement>('[role=option]') : null;
    if (option) choose(Number(option.dataset.index));
  };
  toggle.onclick = () => {
    input.focus({ preventScroll: true });
    if (popup.hidden) open();
    else close();
  };
  clear.onclick = () => {
    input.value = '';
    previous = undefined;
    input.focus({ preventScroll: true });
    open();
  };
  function outside(event: Event) {
    if (!popup.hidden && event.target instanceof Node && !field.contains(event.target)) close();
  }
  document.addEventListener('pointerdown', outside, { signal });
  document.addEventListener('focusin', outside, { signal });
  window.addEventListener('resize', position, { signal });
  window.addEventListener(
    'scroll',
    (event) => {
      if (event.target !== popup) position();
    },
    { capture: true, signal },
  );
  window.visualViewport?.addEventListener('resize', position, { signal });
  window.visualViewport?.addEventListener('scroll', position, { signal });

  return {
    get value() {
      return input.value.trim() ? input.value : undefined;
    },
    close,
    loading() {
      previous = labels.has(input.value) ? input.value : undefined;
      loading = true;
      if (!popup.hidden) render();
    },
    setSources(jobs: string[], succeeded = true) {
      labels = new Set(jobs.filter((job) => job.trim()));
      if (succeeded && previous && input.value === previous && !labels.has(previous))
        input.value = '';
      previous = undefined;
      loading = false;
      render();
    },
    reset() {
      previous = undefined;
      input.value = '';
      syncInput();
      close();
    },
  };
}
