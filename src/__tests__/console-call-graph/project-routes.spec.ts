import { expect, it } from 'vitest';
import type { AgentEvent, ProjectRoute } from '../../../console/call-graph/types';
import {
  applyEvents,
  emptyRecording,
  maxVisibleRequests,
} from '../../../console/call-graph/apiCallTrace';
import { sameTarget, searchRoutes } from '../../../console/call-graph/route';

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

it('切换实例或服务时视为不同监听对象', () => {
  const target = { project: 'config-service', routeId: first.id };
  expect(sameTarget(target, { ...target })).toBe(true);
  expect(sameTarget(target, { ...target, instanceId: 'one' })).toBe(false);
  expect(sameTarget(target, { ...target, project: 'gateway-service' })).toBe(false);
  expect(sameTarget(target, { ...target, routeId: second.id })).toBe(false);
});

it('记录达到窗口后优先淘汰完成项，保留慢请求、锁定项和最新请求', () => {
  let history = applyEvents(emptyRecording(), [
    request('selected', first.id),
    { seq: 2, type: 'end', requestId: 'selected', status: 200, durationMs: 1, dropped: 0 },
    request('running', first.id),
  ]);
  for (let i = 0; i < maxVisibleRequests + 5; i++) {
    history = applyEvents(
      history,
      [
        request('request' + i, first.id),
        { seq: 2, type: 'end', requestId: 'request' + i, status: 200, durationMs: 1, dropped: 0 },
      ],
      'selected',
    );
  }
  expect(history.requests.size).toBe(maxVisibleRequests);
  expect(history.requestCount).toBe(maxVisibleRequests + 7);
  expect(history.requests.has('selected')).toBe(true);
  expect(history.requests.has('running')).toBe(true);
  expect(history.requests.has('request0')).toBe(false);
  expect(history.latestRequestId).toBe('request' + (maxVisibleRequests + 4));
  expect(history.discardedRunning).toBe(0);
});

it('全部请求都在执行时仍保持有界，已锁定请求不会被挤掉', () => {
  const events = Array.from({ length: maxVisibleRequests + 10 }, (_, i) =>
    request(String(i), first.id),
  );
  const recording = applyEvents(emptyRecording(), events, '0');
  expect(recording.requests.size).toBe(maxVisibleRequests);
  expect(recording.discardedRunning).toBe(10);
  expect(recording.requests.has('0')).toBe(true);
  expect(recording.requests.has('1')).toBe(false);
  expect(recording.requests.has(recording.latestRequestId!)).toBe(true);
});
it('检索同时匹配请求方法、URL 和相对文件名，忽略大小写和多余空格', () => {
  expect(searchRoutes([first, second], '  GET   ROUTEs version  ')).toEqual([first]);
  expect(searchRoutes([first, second], 'post /other')).toEqual([]);
  expect(searchRoutes([first, second], ' ')).toEqual([first, second]);
});
