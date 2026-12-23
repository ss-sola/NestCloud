import { button, element, methodSource, toggle, updateText } from './elements.js';
import { defaultFilters, sameMethods, type DiagramView, type MethodModel } from './model.js';
import type { MethodNode } from './types.js';

interface FilterActions {
  apply: () => void;
  locate: (id: string) => void;
  close: () => void;
}

/** 仅在面板打开时维护方法列表；实时状态变化时复用查找框和已有项目。 */
export class MethodFilter {
  readonly panel = element('section', 'cg-overlay cg-filters');
  private readonly search = element('input');
  private readonly list = element('div', 'cg-filter-list');
  private readonly seconds = element('input');
  private readonly computation;
  private readonly unexecuted;
  private readonly clear: HTMLButtonElement;
  private readonly model: MethodModel;
  private readonly actions: FilterActions;
  private readonly items = new Map<string, ReturnType<MethodFilter['createItem']>>();
  private candidates?: MethodNode[];

  constructor(model: MethodModel, actions: FilterActions) {
    this.model = model;
    this.actions = actions;
    this.panel.hidden = true;
    this.panel.setAttribute('aria-label', '过滤方法');
    const toolbar = element('div', 'cg-tools');
    this.search.type = 'search';
    this.search.placeholder = '搜索服务名、方法名或源码位置';
    this.search.setAttribute('aria-label', '搜索方法');
    this.search.oninput = () => this.filterList();
    this.clear = button('清除过滤', () => {
      model.filters = defaultFilters();
      model.filters.hideStatic = false;
      this.seconds.value = '';
      actions.apply();
    });
    toolbar.append(this.search, this.clear, button('关闭', actions.close, '关闭方法过滤'));
    this.computation = toggle('过滤静态方法', model.filters.hideStatic, (value) => {
      model.filters.hideStatic = value;
      actions.apply();
    });
    this.unexecuted = toggle('过滤未执行方法', model.filters.hideUnexecuted, (value) => {
      model.filters.hideUnexecuted = value;
      actions.apply();
    });
    const options = element('div', 'cg-options');
    const label = element('label', 'cg-duration');
    this.seconds.type = 'number';
    this.seconds.inputMode = 'decimal';
    this.seconds.min = '0';
    this.seconds.step = 'any';
    this.seconds.placeholder = '不限';
    this.seconds.setAttribute('aria-label', '最短执行时间（秒）');
    this.seconds.oninput = () => {
      model.filters.minimumSeconds = this.seconds.validity.rangeUnderflow ? '' : this.seconds.value;
      actions.apply();
    };
    const field = element('span', 'cg-seconds');
    const unit = element('span', '', '秒');
    unit.setAttribute('aria-hidden', 'true');
    field.append(this.seconds, unit);
    label.append(element('span', '', '最短执行时间'), field);
    options.append(this.computation.control, this.unexecuted.control, label);
    this.panel.append(
      toolbar,
      options,
      element(
        'p',
        'cg-note',
        '勾选方法可隐藏其全部调用。静态过滤仅隐藏纯本地计算，耗时过滤保留执行中和达到阈值的调用。',
      ),
      this.list,
    );
  }

  open(view: DiagramView, hasRequest: boolean) {
    this.panel.hidden = false;
    this.update(view, hasRequest);
    this.search.focus({ preventScroll: true });
    this.search.select();
  }

  get keyword() {
    return this.search.value;
  }

  restore(keyword = '') {
    this.panel.hidden = true;
    this.search.value = keyword;
    this.seconds.value = this.model.filters.minimumSeconds;
    this.candidates = undefined;
    this.items.clear();
    this.list.replaceChildren();
  }

  update(view: DiagramView, hasRequest: boolean) {
    if (this.panel.hidden) return;
    const { excluded, hideStatic, hideUnexecuted, minimumSeconds } = this.model.filters;
    this.clear.disabled = !excluded.size && !hideStatic && !hideUnexecuted && !minimumSeconds;
    this.computation.input.checked = hideStatic;
    this.unexecuted.input.checked = hideUnexecuted;
    this.unexecuted.input.disabled = this.seconds.disabled = !hasRequest;
    if (!this.candidates || !sameMethods(this.candidates, view.candidates)) {
      this.candidates = view.candidates;
      this.items.clear();
      for (const node of view.candidates) this.items.set(node.id, this.createItem(node));
      this.filterList();
    }
    for (const node of view.candidates) {
      const { id, computationOnly } = node;
      const item = this.items.get(id)!;
      item.checkbox.checked = !view.visible.has(id);
      item.checkbox.disabled = view.automatic.has(id);
      item.locate.disabled = !view.visible.has(id);
      const prefix =
        computationOnly && this.model.known.has(id)
          ? hideStatic
            ? '已过滤本地计算 · '
            : '本地同步计算 · '
          : '';
      updateText(item.location, prefix + methodSource(node));
    }
  }

  private createItem(node: MethodNode) {
    const row = element('div', 'cg-filter-row');
    const label = element('label');
    const checkbox = element('input', 'form-check-input');
    checkbox.type = 'checkbox';
    const text = node.name + '（' + methodSource(node) + '）';
    checkbox.setAttribute('aria-label', '隐藏 ' + text);
    checkbox.onchange = () => {
      const { excluded } = this.model.filters;
      if (checkbox.checked) excluded.add(node.id);
      else excluded.delete(node.id);
      this.actions.apply();
    };
    const info = element('span');
    const location = element('small');
    info.append(element('strong', '', node.name), location);
    label.append(checkbox, info);
    const locate = button('定位', () => this.actions.locate(node.id), '定位 ' + text);
    row.append(label, locate);
    return { row, checkbox, location, locate, search: text.toLowerCase() };
  }

  private filterList() {
    const terms = this.search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const fragment = document.createDocumentFragment();
    for (const item of this.items.values()) {
      if (terms.every((word) => item.search.includes(word))) fragment.append(item.row);
    }
    if (!fragment.childElementCount)
      fragment.append(element('p', 'cg-note', '没有匹配的具名方法。'));
    this.list.replaceChildren(fragment);
  }
}
