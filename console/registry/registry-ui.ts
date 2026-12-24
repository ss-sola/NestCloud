import { elementById, escapeHtml, formatDateTime } from '../utils.js';
import {
  getSelectedService,
  loadRegistryDashboard,
  registryAudits,
  registryOverview,
  registryQuery,
  registryServices,
  selectRegistryService,
  selectedServiceName,
  setRegistryInstanceAvailability,
  setRegistryInstanceWeight,
  type RegistryServiceHealth,
} from './registry-data.js';

const healthLabels: Record<RegistryServiceHealth, string> = {
  healthy: '健康',
  warning: '预警',
  critical: '连续失败',
  unavailable: '无可用实例',
};

let weightSavePending = false;

function renderHealthBadge(health: RegistryServiceHealth, score?: number | null) {
  const label = health === 'critical' && score != null ? '异常' : healthLabels[health];
  const text = score == null ? label : `${label} · ${score} 分`;
  return `<span class="registry-badge text-nowrap health-${escapeHtml(health)}">${escapeHtml(text)}</span>`;
}

export function bindRegistryEvents() {
  elementById('registryRefreshBtn').onclick = () => loadRegistryDashboard();
  const search = elementById<HTMLInputElement>('registrySearchInput');
  search.oninput = () => loadRegistryDashboard({ search: search.value.trim() });
  const group = elementById<HTMLSelectElement>('registryGroupFilter');
  group.onchange = () => loadRegistryDashboard({ group: group.value });
  const limit = elementById<HTMLSelectElement>('registryAuditLimit');
  limit.onchange = () => loadRegistryDashboard({ auditLimit: Number(limit.value) });

  const table = elementById('registryInstanceTableBody');
  const status = elementById('registryWeightStatus');
  const showWeightStatus = (message: string, error = false) => {
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle('text-danger', error);
  };
  table.onsubmit = async (event) => {
    if (
      !(event.target instanceof HTMLFormElement) ||
      !event.target.matches('.registry-weight-form')
    ) {
      return;
    }
    event.preventDefault();
    if (weightSavePending) return;
    const form = event.target;
    const { id, leaseId } = form.dataset;
    const input = form.querySelector<HTMLInputElement>('input')!;
    const button = form.querySelector<HTMLButtonElement>('button')!;
    const instance = getSelectedService()?.instances.find(
      (item) => item.id === id && item.leaseId === leaseId,
    );
    if (!instance?.leaseId || !input.checkValidity()) return;

    const weight = input.valueAsNumber;
    weightSavePending = true;
    button.disabled = true;
    input.readOnly = true;
    showWeightStatus('');
    try {
      await setRegistryInstanceWeight({ id: instance.id, leaseId: instance.leaseId, weight });
      input.defaultValue = String(weight);
      showWeightStatus('实例权重已保存。');
    } catch (error) {
      showWeightStatus(error instanceof Error ? error.message : '权重保存失败，请重试。', true);
    } finally {
      input.readOnly = false;
      button.disabled = false;
      weightSavePending = false;
      if (table.isConnected) renderInstanceTable();
    }
  };
}

export function renderRegistryDashboard() {
  renderOverview();
  renderGroupFilter();
  renderServiceTable();
  renderInstanceTable();
  renderAuditTable();
}

function renderOverview() {
  if (!registryOverview) {
    return;
  }

  elementById('registryStorageType').textContent =
    registryOverview.storageType === 'redis' ? 'Redis' : 'Memory';
  elementById('registryServiceCount').textContent = String(registryOverview.serviceCount ?? 0);
  elementById('registryInstanceCount').textContent = String(registryOverview.instanceCount ?? 0);
  elementById('registryAuditCount').textContent = String(registryOverview.auditCount ?? 0);
  elementById('registerMetricCount').textContent = String(
    registryOverview.metrics?.registerCount ?? 0,
  );
  elementById('unregisterMetricCount').textContent = String(
    (registryOverview.metrics?.unregisterCount ?? 0) + (registryOverview.metrics?.expireCount ?? 0),
  );
  elementById('heartbeatInstanceCount').textContent =
    `${registryOverview.heartbeat?.healthyInstanceCount ?? 0} / ${registryOverview.heartbeat?.timedOutInstanceCount ?? 0}`;
  elementById('discoverMetricCount').textContent =
    `${registryOverview.metrics?.discoverCount ?? 0} / ${registryOverview.metrics?.discoverMissCount ?? 0}`;
  elementById('registryLatestHeartbeat').textContent =
    `最近心跳 ${registryOverview.latestHeartbeatAt ? formatDateTime(registryOverview.latestHeartbeatAt) : '—'}`;
  elementById('registryLastChangeAt').textContent =
    `最近变更 ${registryOverview.latestChangeAt ? formatDateTime(registryOverview.latestChangeAt) : '—'}`;
  elementById<HTMLInputElement>('registrySearchInput').value = registryQuery.search;
  elementById<HTMLSelectElement>('registryAuditLimit').value = String(registryQuery.auditLimit);
}

function renderGroupFilter() {
  const filter = elementById<HTMLSelectElement>('registryGroupFilter');
  const groups = Array.from(
    new Set(registryServices.flatMap((service) => service.groups || []).filter(Boolean)),
  ).sort();

  filter.innerHTML = '<option value="">全部分组</option>';
  groups.forEach((group) => {
    const option = document.createElement('option');
    option.value = group;
    option.textContent = group;
    filter.appendChild(option);
  });
  filter.value = registryQuery.group;
}

function renderServiceTable() {
  const tbody = elementById('registryServiceTableBody');
  const empty = elementById('registryServiceEmpty');
  tbody.innerHTML = '';

  if (!registryServices.length) {
    empty.style.display = 'block';
    return;
  }

  empty.style.display = 'none';

  registryServices.forEach((service) => {
    const tr = document.createElement('tr');
    if (service.name === selectedServiceName) {
      tr.classList.add('registry-row-active');
    }
    const query = new URLSearchParams({ service: service.name }).toString();
    tr.innerHTML = `
      <td><a href="#" class="registry-table-link" data-name="${escapeHtml(service.name)}">${escapeHtml(service.name)}</a></td>
      <td>${service.instanceCount}</td>
      <td>${renderHealthBadge(service.health ?? 'unavailable', service.healthScore)}</td>
      <td>
        <div class="registry-group-badges">
          ${
            service.groups.length
              ? service.groups
                  .map((group) => `<span class="registry-badge">${escapeHtml(group)}</span>`)
                  .join('')
              : '<span class="registry-badge muted">未分组</span>'
          }
        </div>
      </td>
      <td>${service.latestHeartbeatAt ? formatDateTime(service.latestHeartbeatAt) : '—'}</td>
      <td><div class="registry-row-actions">
        <a class="registry-table-link" href="#monitor?${query}">服务监控</a>
        <a class="registry-table-link" href="#call-graph?${query}">接口调用图</a>
        <button class="btn btn-sm btn-outline-primary registry-view-service" data-name="${escapeHtml(service.name)}">查看实例</button>
      </div></td>
    `;
    tbody.appendChild(tr);
  });

  tbody
    .querySelectorAll<HTMLElement>('.registry-table-link[data-name], .registry-view-service')
    .forEach((element) => {
      element.onclick = (event) => {
        event.preventDefault();
        const { name } = element.dataset;
        if (name !== undefined) selectRegistryService(name);
      };
    });
}

function renderInstanceTable() {
  const selectedService = getSelectedService();
  const tbody = elementById('registryInstanceTableBody');
  const empty = elementById('registryInstanceEmpty');

  elementById('selectedServiceName').textContent = selectedService?.name || '-';
  elementById('selectedServiceInstanceCount').textContent = String(
    selectedService?.instances.length ?? 0,
  );
  elementById('selectedServiceGroups').textContent =
    selectedService?.groups?.join(', ') || '未分组';

  const active = document.activeElement;
  if (
    active instanceof HTMLInputElement &&
    active.matches('.registry-weight-value') &&
    tbody.contains(active) &&
    selectedService?.instances.some(
      ({ id, leaseId }) =>
        id === active.form?.dataset.id && leaseId === active.form?.dataset.leaseId,
    )
  ) {
    return;
  }
  const drafts = new Map<string, { leaseId: string; value: string }>();
  for (const input of tbody.querySelectorAll<HTMLInputElement>('.registry-weight-value')) {
    const { id, leaseId } = input.form?.dataset ?? {};
    if (id && leaseId && input.value !== input.defaultValue) {
      drafts.set(id, { leaseId, value: input.value });
    }
  }
  tbody.innerHTML = '';

  if (!selectedService || !selectedService.instances.length) {
    empty.style.display = 'block';
    return;
  }

  empty.style.display = 'none';

  selectedService.instances.forEach((instance) => {
    const tr = document.createElement('tr');
    const canEdit = instance.leaseId && typeof instance.weight === 'number';
    tr.innerHTML = `
      <td>${escapeHtml(instance.id)}</td>
      <td>${escapeHtml(instance.baseUrl || `${instance.host}:${instance.port}`)}</td>
      <td>${instance.group ? `<span class="registry-badge">${escapeHtml(instance.group)}</span>` : '<span class="registry-badge muted">未分组</span>'}</td>
      <td>${formatDateTime(instance.lastHeartbeat)}</td>
      <td>${instance.health ? renderHealthBadge(instance.health) : '—'}</td>
      <td class="text-nowrap">${
        canEdit
          ? `<form class="registry-weight-form d-flex gap-1 align-items-center" data-id="${escapeHtml(instance.id)}" data-lease-id="${escapeHtml(instance.leaseId)}">
          <input class="form-control form-control-sm registry-weight-value" type="number" min="0" max="1000" step="1"
            aria-label="${escapeHtml(instance.id)} 的权重" value="${escapeHtml(instance.weight)}" required />
          <button class="btn btn-sm btn-outline-primary" type="submit" ${weightSavePending ? 'disabled' : ''}>保存</button>
        </form>`
          : escapeHtml(instance.weight ?? '—')
      }</td>
      <td><div class="registry-instance-meta">${escapeHtml(JSON.stringify(instance.metadata || {}, null, 2))}</div></td>
      <td>
        <label class="form-check form-switch text-nowrap mb-0">
          <input class="form-check-input registry-availability" type="checkbox" role="switch"
            aria-label="${escapeHtml(instance.id)} 接收流量" data-id="${escapeHtml(instance.id)}"
            ${instance.disabled ? '' : 'checked'} />
          <span class="form-check-label">接收流量</span>
        </label>
      </td>
    `;
    const draft = drafts.get(instance.id);
    const input = tr.querySelector<HTMLInputElement>('.registry-weight-value');
    if (input && draft && draft.leaseId === instance.leaseId) input.value = draft.value;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll<HTMLInputElement>('.registry-availability').forEach((element) => {
    element.onchange = async () => {
      const { id } = element.dataset;
      if (id === undefined) return;
      const enabled = element.checked;
      element.disabled = true;
      try {
        await setRegistryInstanceAvailability(id, enabled);
      } catch {
        element.checked = !enabled;
      } finally {
        element.disabled = false;
      }
    };
  });
}

function renderAuditTable() {
  const tbody = elementById('registryAuditTableBody');
  const empty = elementById('registryAuditEmpty');
  tbody.innerHTML = '';

  if (!registryAudits.length) {
    empty.style.display = 'block';
    return;
  }

  empty.style.display = 'none';

  registryAudits.forEach((event) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${formatDateTime(event.timestamp)}</td>
      <td><span class="registry-audit-type ${escapeHtml(event.type)}">${escapeHtml(formatAuditType(event.type))}</span></td>
      <td>${escapeHtml(event.serviceName || '-')}</td>
      <td>${escapeHtml(event.instanceId || '-')}</td>
      <td>${escapeHtml(event.message || '-')}</td>
    `;
    tbody.appendChild(tr);
  });
}

function formatAuditType(type: string) {
  switch (type) {
    case 'register':
      return '注册';
    case 'unregister':
      return '下线';
    case 'disable':
      return '手动摘除';
    case 'enable':
      return '恢复';
    case 'expire':
      return '超时摘除';
    case 'heartbeat-miss':
      return '心跳失败';
    case 'discover-miss':
      return '发现失败';
    case 'weight':
      return '权重调整';
    default:
      return type;
  }
}
