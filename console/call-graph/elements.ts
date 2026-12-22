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
