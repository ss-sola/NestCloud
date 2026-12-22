import { online, TraceAccessError, type TraceLogScope, type TraceSource } from './api.js';
import { bindCalendar } from './calendar.js';
import { TraceDetail } from './detail.js';
import { FileSource } from './file-source.js';
import { filePageSize, jobLabel, TraceTables, type OpenTrace } from './tables.js';

const titles = { errors: '最近错误链路', ranking: '慢接口排行榜', files: '文件链路' };
type Tab = keyof typeof titles;
const traceIdPattern = /^[a-f\d]{32}$/i;
const servicePattern = /^[a-z\d][a-z\d_.-]{0,79}$/i;

function setMessage(target: HTMLElement, text = '') {
  target.hidden = !text;
  target.textContent = text;
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : '加载失败，请重试。';
}

export async function initTraceLogUI(): Promise<() => void> {
  const response = await fetch('html/trace-log.html');
  if (!response.ok) throw new Error('集中日志页面加载失败');
  const container = document.querySelector<HTMLElement>('.main-content')!;
  const template = document.createElement('template');
  template.innerHTML = await response.text();
  container.replaceChildren(template.content.cloneNode(true));
  return mountTraceLog(container.querySelector<HTMLElement>('.nc-trace-log')!);
}

export function mountTraceLog(root: HTMLElement): () => void {
  const get = <T extends HTMLElement = HTMLElement>(name: string) =>
    root.querySelector<T>('[data-' + name + ']')!;
  const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-tab]'));
  const selector = get<HTMLSelectElement>('jobs');
  const custom = get<HTMLInputElement>('custom-job');
  const search = get<HTMLInputElement>('search');
  const status = get<HTMLInputElement>('status');
  const threshold = get<HTMLInputElement>('threshold');
  const form = get<HTMLFormElement>('filters');
  const refresh = get<HTMLButtonElement>('refresh');
  const picker = get<HTMLInputElement>('picker');
  const importButton = get<HTMLButtonElement>('import');
  const cancel = get<HTMLButtonElement>('cancel');
  const fileInfo = get('file-info');
  const importStatus = get('import-status');
  const returnOnline = get<HTMLButtonElement>('online');
  const sourceInfo = get('source-info');
  const formError = get('form-error');
  const lifetime = new AbortController();
  let active: Tab = 'errors';
  let source: TraceSource = online;
  let file: FileSource | undefined;
  let fileName: string | undefined;
  let importing: FileSource | undefined;
  let listRequest: AbortController | undefined;
  let sourceRequest: AbortController | undefined;
  let unavailable: string | undefined;
  let initialQuery = false;
  const calendar = bindCalendar(root, lifetime.signal, () => {
    if (!file) void discover(false);
  });
  const detail = new TraceDetail(root);
  const open: OpenTrace = (traceId, scope, initialView = 'graph') => {
    calendar.close();
    void detail.open({
      source,
      traceId,
      scope,
      initialView,
      fileName,
      returnLabel:
        '返回' +
        (active === 'errors' ? '错误链路' : active === 'ranking' ? '慢接口排行' : '文件链路'),
    });
  };
  const tables = new TraceTables(root, open);

  function selectedJob() {
    const choice = selector.selectedOptions[0];
    if (choice?.dataset.custom !== undefined) return custom.value;
    if (choice?.dataset.unnamed !== undefined) return '';
    return choice?.value || undefined;
  }

  function configureSource() {
    const manual = selector.selectedOptions[0]?.dataset.custom !== undefined;
    get('custom-field').hidden = !manual;
    custom.disabled = !manual;
    custom.required = manual;
  }

  function setSources(jobs: string[], keep = false) {
    const previous = keep ? selectedJob() : undefined;
    const manual = keep && selector.selectedOptions[0]?.dataset.custom !== undefined;
    const labels = new Set(jobs);
    if (!file) labels.add('');
    if (previous !== undefined && !manual) labels.add(previous);
    const options = [new Option('全部来源', '')];
    for (const job of labels) {
      const option = new Option(jobLabel(job), job || '__unnamed');
      if (!job) option.dataset.unnamed = '';
      option.selected = !manual && job === previous;
      options.push(option);
    }
    if (!file) {
      const other = new Option('手动输入来源…', '__manual');
      other.dataset.custom = '';
      other.selected = manual;
      options.push(other);
    }
    selector.replaceChildren(...options);
    configureSource();
  }

  async function discover(reload: boolean) {
    sourceRequest?.abort();
    sourceRequest = new AbortController();
    const { signal } = sourceRequest;
    sourceInfo.hidden = true;
    try {
      const result = await online.sources(calendar.range, signal);
      if (signal.aborted) return;
      unavailable = result.configured ? undefined : '当前未配置 Loki，可导入本地日志文件。';
      setSources(result.jobs, true);
      if (unavailable) {
        sourceInfo.hidden = false;
        get('source-text').textContent = unavailable;
      }
    } catch (error) {
      if (signal.aborted) return;
      unavailable = error instanceof TraceAccessError ? error.message : undefined;
      sourceInfo.hidden = false;
      get('source-text').textContent =
        unavailable ?? '未能获取来源列表：' + messageOf(error) + ' 可手动输入来源或直接导入文件。';
    }
    // 首次发现来源期间允许用户直接查询，迟到的发现结果不能重复提交或覆盖查询。
    if (initialQuery) {
      initialQuery = false;
      if (!unavailable) void loadList({});
      else tables.message(titles[active], '在线查询不可用，仍可导入本地日志文件。');
    } else if (reload) submit();
  }

  function readScope(): TraceLogScope {
    return { ...calendar.range, job: selectedJob() };
  }

  function resetFields() {
    form.reset();
    selector.selectedIndex = 0;
    configureSource();
    calendar.reset(!!file);
    get('services').replaceChildren();
    setMessage(formError);
  }

  function selectTab(tab: Tab) {
    active = tab;
    for (const button of tabs) {
      button.hidden = button.dataset.tab === 'files' && !file;
      button.setAttribute('aria-pressed', String(button.dataset.tab === tab));
    }
    get('status-field').hidden = status.disabled = tab !== 'errors';
    get('threshold-field').hidden = threshold.disabled = tab !== 'ranking';
    get('input-label').textContent =
      tab === 'files' ? 'traceId' : tab === 'ranking' ? '服务' : '服务名或 traceId';
    search.placeholder =
      tab === 'files'
        ? '输入 32 位 traceId'
        : tab === 'ranking'
          ? '全部服务'
          : '输入服务名或 32 位 traceId';
    if (tab === 'files' || traceIdPattern.test(search.value.trim())) search.value = '';
    setMessage(formError);
    calendar.close();
  }

  async function loadList(scope: TraceLogScope, service?: string, page = 0) {
    initialQuery = false;
    listRequest?.abort();
    listRequest = new AbortController();
    const { signal } = listRequest;
    const title = titles[active];
    const current = source;
    refresh.disabled = true;
    tables.message(title, active === 'ranking' ? '正在统计接口耗时…' : '正在读取日志…');
    try {
      if (active === 'files' && file) {
        const result = await file.page({ page, size: filePageSize, scope }, signal);
        if (!signal.aborted)
          tables.files(result, scope, {
            page,
            go: (index) => void loadList(scope, undefined, index),
          });
      } else if (active === 'ranking') {
        const filters = { ...scope, service, thresholdMs: threshold.valueAsNumber };
        const rows = await current.ranking(filters, signal);
        if (signal.aborted) return;
        const names = [...new Set(rows.map((item) => item.service))];
        get('services').replaceChildren(...names.map((name) => new Option(name, name)));
        tables.ranking(rows, filters, current);
      } else {
        const result = await current.errors(
          { ...scope, service, status: status.value ? status.valueAsNumber : undefined },
          signal,
        );
        if (!signal.aborted) tables.errors(result, scope);
      }
    } catch (error) {
      if (!signal.aborted) tables.message(title, messageOf(error), true);
    } finally {
      if (!signal.aborted) refresh.disabled = false;
    }
  }

  function submit() {
    setMessage(formError);
    if (!file && unavailable) {
      tables.message(titles[active], '在线查询不可用，仍可导入本地日志文件。');
      return;
    }
    const scope = readScope();
    const value = search.value.trim();
    if (!custom.reportValidity()) return;
    if (active !== 'ranking' && traceIdPattern.test(value)) {
      if (/^0+$/.test(value)) return setMessage(formError, '请输入非全零的 traceId。');
      open(value.toLowerCase(), scope);
      return;
    }
    if (!form.reportValidity()) return;
    if (active === 'files' && value) return setMessage(formError, '请输入 32 位十六进制 traceId。');
    if (!file && value && !servicePattern.test(value))
      return setMessage(formError, '请输入有效的服务名或 32 位 traceId。');
    void loadList(scope, value || undefined);
  }

  function setImportBusy(busy: boolean) {
    importButton.disabled = busy;
    cancel.hidden = !busy;
    get('tabs').inert = busy;
    get('results').inert = busy;
    form.inert = busy;
    sourceInfo.inert = busy;
  }

  function stopImport() {
    importing?.close();
    importing = undefined;
    setImportBusy(false);
    setMessage(importStatus);
  }

  async function importFiles(files: File[]) {
    if (!files.length) return;
    stopImport();
    setImportBusy(true);
    setMessage(importStatus, '正在导入 0%');
    let next: FileSource | undefined;
    try {
      next = new FileSource();
      importing = next;
      const result = await next.load(files, lifetime.signal, (percent) => {
        setMessage(importStatus, '正在导入 ' + percent + '%');
      });
      if (importing !== next || lifetime.signal.aborted) return;
      importing = undefined;
      sourceRequest?.abort();
      listRequest?.abort();
      file?.close();
      file = next;
      source = file;
      fileName = files.map((item) => item.name).join('、');
      const skipped = result.skipped ? ' · 已跳过 ' + result.skipped + ' 条无效记录' : '';
      setMessage(
        fileInfo,
        fileName +
          ' · ' +
          result.events +
          ' 条事件 · ' +
          result.traces +
          ' 条链路' +
          skipped +
          ' · 仅在本页读取',
      );
      sourceInfo.hidden = true;
      returnOnline.hidden = false;
      setMessage(importStatus);
      setSources(result.jobs);
      resetFields();
      selectTab('files');
      submit();
    } catch (error) {
      if (importing !== next || lifetime.signal.aborted) return;
      next?.close();
      importing = undefined;
      setMessage(importStatus, messageOf(error));
    } finally {
      if (!importing) setImportBusy(false);
    }
  }

  function reset() {
    resetFields();
    if (!file) void discover(false);
    submit();
  }

  form.noValidate = true;
  form.onsubmit = (event) => {
    event.preventDefault();
    submit();
  };
  selector.onchange = () => {
    configureSource();
    if (!custom.disabled) custom.focus();
  };
  for (const button of tabs) {
    button.onclick = () => {
      selectTab(button.dataset.tab as Tab);
      submit();
    };
  }
  refresh.onclick = () => {
    if (!file) void discover(false);
    submit();
  };
  get('retry').onclick = () => void discover(true);
  get('reset').onclick = reset;
  importButton.onclick = () => picker.click();
  cancel.onclick = stopImport;
  picker.onchange = () => {
    const files = Array.from(picker.files ?? []);
    picker.value = '';
    void importFiles(files);
  };
  function startOnline() {
    stopImport();
    listRequest?.abort();
    file?.close();
    file = undefined;
    source = online;
    fileName = undefined;
    unavailable = undefined;
    setMessage(fileInfo);
    returnOnline.hidden = true;
    setSources([]);
    resetFields();
    selectTab('errors');
    tables.message(titles[active], '正在读取日志来源…');
    initialQuery = true;
    void discover(false);
  }
  returnOnline.onclick = startOnline;
  startOnline();
  return () => {
    lifetime.abort();
    sourceRequest?.abort();
    listRequest?.abort();
    stopImport();
    file?.close();
    detail.destroy();
    tables.clear();
    root.remove();
  };
}
