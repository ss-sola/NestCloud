import { initConfigUI } from './config/main.js';
import { initRegistryUI } from './registry/main.js';
import { showAlert } from './utils.js';
import { initServiceMonitorUI } from './registry/service-monitor.js';

type MenuAction = (service?: string) => Promise<void | (() => void)>;
let activeMenu: Element | null = null;
let activeCleanup: (() => void) | null = null;

const isNarrow = () => window.innerWidth <= 768;

function closeMobileMenu() {
  if (!isNarrow()) return;
  document.querySelector('.sidebar')?.classList.remove('active');
  document.getElementById('sidebarToggle')?.setAttribute('aria-expanded', 'false');
}

function bindSidebarState() {
  const sidebar = document.querySelector<HTMLElement>('.sidebar');
  const toggle = document.getElementById('sidebarToggle');
  if (!sidebar || !toggle) return;

  let collapsed = false;
  const sync = () => {
    const narrow = isNarrow();
    if (!narrow) sidebar.classList.remove('active');
    document.body.classList.toggle('sidebar-collapsed', !narrow && collapsed);
    const expanded = narrow ? sidebar.classList.contains('active') : !collapsed;
    toggle.setAttribute('aria-expanded', String(expanded));
  };
  toggle.addEventListener('click', () => {
    if (isNarrow()) sidebar.classList.toggle('active');
    else collapsed = !collapsed;
    sync();
  });

  window.addEventListener('resize', sync);
  document.addEventListener('pointerdown', (event) => {
    if (sidebar.classList.contains('active') && !sidebar.contains(event.target as Node))
      closeMobileMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sidebar.classList.contains('active')) {
      closeMobileMenu();
      toggle.focus();
    }
  });
  sync();
}

const routes = new Map<string, MenuAction>([
  ['#registry', initRegistryUI],
  ['#monitor', initServiceMonitorUI],
  ['#config', initConfigUI],
  ['#trace-log', async () => (await import('./trace-log/main.js')).initTraceLogUI()],
  [
    '#call-graph',
    async (service) => (await import('./call-graph/main.js')).initCallGraphUI(service),
  ],
]);

// 多个页面共享 main-content，挂载串行执行，快速切换时只加载最后选中的页面。
let requestedMenu: HTMLAnchorElement | undefined;
let requestedService = '';
let activeService = '';
let switching = false;
async function navigate() {
  const links = document.querySelectorAll<HTMLAnchorElement>('.sidebar .menu-item[href]');
  const [hash, query] = location.hash.split('?', 2);
  const current = [...links].find((link) => link.hash === hash);
  requestedService =
    current && (hash === '#monitor' || hash === '#call-graph')
      ? (new URLSearchParams(query).get('service') ?? '')
      : '';
  requestedMenu = current ?? links[0];
  if (switching) return;
  switching = true;
  try {
    while (requestedMenu && (requestedMenu !== activeMenu || requestedService !== activeService)) {
      const service = requestedService;
      const item: HTMLAnchorElement = requestedMenu;
      const mount = routes.get(item.hash);
      if (!mount) break;
      activeCleanup?.();
      activeCleanup = null;
      activeMenu = null;
      for (const link of links) {
        link.classList.toggle('active', link === item);
        if (link === item) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
      closeMobileMenu();
      document.title = item.getAttribute('aria-label') + ' · NestCloud';
      try {
        const cleanup = await mount(service);
        activeService = service;
        activeMenu = item;
        activeCleanup = typeof cleanup === 'function' ? cleanup : null;
      } catch {
        if (requestedMenu !== item || requestedService !== service) continue;
        showAlert('页面加载失败，请重新选择菜单。', 'danger');
        break;
      }
    }
  } finally {
    switching = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  bindSidebarState();
  window.addEventListener('hashchange', navigate);
  for (const item of document.querySelectorAll<HTMLAnchorElement>('.sidebar .menu-item[href]')) {
    item.addEventListener('click', () => {
      if (item.hash === location.hash) {
        closeMobileMenu();
        void navigate();
      }
    });
  }
  void navigate();
});
