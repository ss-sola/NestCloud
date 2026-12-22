import { expect, it } from 'vitest';
import type { AgentEvent, ProjectRoute } from '../../../console/call-graph/types';
import {
  applyEvents,
  emptyRecording,
  maxProjectRequests,
  maxVisibleRequests,
} from '../../../console/call-graph/apiCallTrace';
import { requestRouteResolver, searchRoutes } from '../../../console/call-graph/route';

const first: ProjectRoute = {
  id: 'get:12',
  method: 'GET',
  path: '/version/:id',
  file: 'routes.ts',
  line: 12,
};
const second: ProjectRoute = { ...first, id: 'post:48', method: 'POST', line: 48 };
const request = (
  id: string,
  routeId?: string,
  method = 'GET',
  path = '/version/2',
): Extract<AgentEvent, { type: 'request' }> => ({
  type: 'request',
  seq: 1,
  requestId: id,
  startedAt: 1,
  routeId,
  path,
  method,
});

it('uses explicit scanner IDs and only attributes genuinely unique legacy method/path pairs', () => {
  const resolve = requestRouteResolver([
    first,
    second,
    { ...first, id: 'health', path: '/version/health' },
  ]);
  expect(resolve(request('a', first.id, 'GET', '/version/health'))).toBe(first.id);
  expect(resolve(request('a', 'unscanned'))).toBeUndefined();
  expect(resolve(request('a', undefined, 'GET', '/version/health'))).toBeUndefined();
  expect(resolve(request('a', undefined, 'GET', '/version/2?q=1'))).toBe(first.id);
  expect(resolve(request('a', undefined, 'POST', '/version/2'))).toBe(second.id);
  const captured = requestRouteResolver([
    first,
    { ...first, id: 'numeric', path: '/version/:id(\\d+)' },
  ]);
  expect(captured(request('a', undefined, 'GET', '/version/2'))).toBeUndefined();
  expect(captured(request('a', 'numeric', 'GET', '/version/2'))).toBe('numeric');
});

it('separates retention limits and keeps slow in-flight calls as newer routes finish', () => {
  let history = applyEvents(emptyRecording(), [request('slow', first.id)]);
  for (let i = 0; i < maxVisibleRequests + 5; i++) {
    history = applyEvents(history, [
      request('post' + i, second.id),
      { seq: 2, type: 'end', requestId: 'post' + i, status: 200, durationMs: 1, dropped: 0 },
    ]);
  }
  expect(history.requests.has('slow')).toBe(true);
  expect(history.requests.size).toBe(maxVisibleRequests + 1);
  for (let i = 0; i < maxProjectRequests; i++) {
    history = applyEvents(history, [
      request('req' + i, 'route' + i),
      { seq: 2, type: 'end', requestId: 'req' + i, status: 200, durationMs: 1, dropped: 0 },
    ]);
  }
  expect(history.requests.size).toBe(maxProjectRequests);
  expect(history.requests.has('slow')).toBe(true);
});

it('检索同时匹配请求方法、URL 和相对文件名，忽略大小写和多余空格', () => {
  expect(searchRoutes([first, second], '  GET   ROUTEs version  ')).toEqual([first]);
  expect(searchRoutes([first, second], 'post /other')).toEqual([]);
  expect(searchRoutes([first, second], ' ')).toEqual([first, second]);
});
