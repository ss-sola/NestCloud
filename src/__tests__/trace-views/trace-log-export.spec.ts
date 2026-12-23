import { expect, it } from 'vitest';
import type { TraceLogEntry } from '../../../console/trace-log/api';
import {
  buildTraceLogExport,
  buildTraceLogFile,
} from '../../../console/trace-log/views/traceLogExport';

it('导出的 JSON 可跨分块保留日志次序、中文及换行符，空结果同样可解析', async () => {
  const metadata = {
    traceId: 'e'.repeat(32),
    job: '日志 "来源"\n一',
    truncated: false,
    incompleteStructure: false,
  };
  const entries: TraceLogEntry[] = Array.from({ length: 1150 }, (_, index) => ({
    entryId: 'entry-' + index,
    timestampNs: '1795269821009000000',
    service: 'service',
    instance: 'instance',
    instanceAddress: null,
    level: 'INFO',
    message: '原文\n' + index + '中'.repeat(120),
  }));
  for (const list of [[], entries]) {
    const input = { ...metadata, list };
    const file = buildTraceLogFile(input);
    expect(file.type).toBe('application/json');
    expect(JSON.parse(await file.text())).toEqual(buildTraceLogExport(input));
  }
});

it('exports the original calls, their log IDs and query completeness for the selected source', () => {
  const traceId = 'a'.repeat(32);
  const httpId = '1'.repeat(16);
  const firstMethodId = '2'.repeat(16);
  const secondMethodId = '3'.repeat(16);
  function entry(entryId: string, timestampNs: string, event: object): TraceLogEntry {
    return {
      entryId,
      timestampNs,
      service: 'wzj-api',
      instance: 'instance-1',
      instanceAddress: null,
      level: 'INFO',
      message: JSON.stringify({ schemaVersion: 1, traceId, ...event }),
    };
  }
  const method = { kind: 'method', name: 'ItemService.read', parentSpanId: httpId };
  const list = [
    entry('method-1', '1795269821003000000', {
      ...method,
      spanId: firstMethodId,
      outcome: 'succeeded',
      durationMs: 2,
    }),
    entry('method-2', '1795269821006000000', {
      ...method,
      spanId: secondMethodId,
      outcome: 'failed',
      durationMs: 3,
    }),
    entry('http', '1795269821008000000', {
      spanId: httpId,
      kind: 'http',
      method: 'GET',
      name: '/items',
      status: 200,
      outcome: 'failed',
      startedAtMs: 1795269821000,
      durationMs: 8,
    }),
  ];
  const range = { startDate: '2026-11-20', endDate: '2026-11-21' };
  const output = buildTraceLogExport({
    traceId,
    job: 'wzj-local',
    range,
    list,
    truncated: true,
    incompleteStructure: true,
  });

  expect(JSON.parse(JSON.stringify(output))).toMatchObject({
    schemaVersion: 1,
    traceId,
    job: 'wzj-local',
    dateRange: range,
    truncated: true,
    incompleteStructure: true,
    calls: [
      {
        id: httpId,
        parentId: null,
        sequence: 1,
        operation: 'GET /items',
        outcome: 'failed',
        httpStatus: 200,
        durationMs: 8,
        timestampNs: '1795269821000000000',
        entryIds: ['http'],
      },
      {
        id: firstMethodId,
        parentId: httpId,
        sequence: 2,
        operation: 'ItemService.read',
        outcome: 'succeeded',
        entryIds: ['method-1'],
      },
      {
        id: secondMethodId,
        parentId: httpId,
        sequence: 3,
        operation: 'ItemService.read',
        outcome: 'failed',
        entryIds: ['method-2'],
      },
    ],
    logs: list,
  });
});
