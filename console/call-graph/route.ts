import type { AgentEvent, ProjectRoute } from './types.js';

type RequestEvent = Extract<AgentEvent, { type: 'request' }>;

function matchLiteralTemplate(template: string, path: string) {
  const parts = template.replace(/\/+$/, '').split('/');
  const segments = path.replace(/\/+$/, '').split('/');
  if (segments.length > parts.length) return false;
  return parts.every((part, i) => {
    if (/^:[\w-]+\??$/.test(part)) return Boolean(segments[i]) || part.endsWith('?');
    return part.toLowerCase() === segments[i]?.toLowerCase();
  });
}

/** 以扫描器返回的路由 ID 为准。缺少 ID 时，只归属能唯一匹配的简单路由。 */
export function requestRouteResolver(routes: readonly ProjectRoute[]) {
  const ids = new Set(routes.map((route) => route.id));
  const templates = routes.map((route) => {
    const parts = route.path.split('/');
    const parameter = /[:*?+(){}\\]/;
    const custom = parts.some((part) => parameter.test(part) && !/^:[\w-]+\??$/.test(part));
    const firstParameter = parts.findIndex((part) => parameter.test(part));
    return {
      route,
      uncertainPrefix: custom
        ? (parts.slice(0, firstParameter).join('/') + '/').toLowerCase()
        : undefined,
    };
  });
  return (event: RequestEvent) => {
    if (event.routeId !== undefined) return ids.has(event.routeId) ? event.routeId : undefined;
    const path = event.path.split('?')[0];
    let match: string | undefined;
    const verb = event.method.toUpperCase();
    for (const { route, uncertainPrefix } of templates) {
      if (
        route.method !== verb &&
        route.method !== 'ALL' &&
        !(verb === 'HEAD' && route.method === 'GET')
      )
        continue;
      if (uncertainPrefix !== undefined && route.path !== path) {
        const normalized = path.toLowerCase();
        if (normalized.startsWith(uncertainPrefix) || normalized === uncertainPrefix.slice(0, -1))
          return undefined;
        continue;
      }
      if (route.path !== path && !matchLiteralTemplate(route.path, path)) continue;
      if (match !== undefined) return undefined;
      match = route.id;
    }
    return match;
  };
}

export function searchRoutes(routes: readonly ProjectRoute[], search: string) {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return routes;
  return routes.filter(({ method, path, file }) => {
    const haystack = [method, path, file].join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}
