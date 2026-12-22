export type SvgAttributes = Readonly<Record<string, string | number | boolean | null | undefined>>;

/** All labels come from source or telemetry. Insert them as text, never as markup. */
export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: SvgAttributes = {},
  text?: string | number,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== null) element.setAttribute(key, String(value));
  }
  if (text !== undefined) element.textContent = String(text);
  return element;
}

/** 给原生 SVG 卡片和连线提供与按钮一致的键盘操作。 */
export function bindActivation(element: SVGElement, label: string, activate: () => void) {
  element.setAttribute('role', 'button');
  element.setAttribute('aria-label', label);
  element.setAttribute('tabindex', '0');
  element.addEventListener('click', (event) => {
    event.stopPropagation();
    activate();
  });
  element.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) activate();
  });
}
