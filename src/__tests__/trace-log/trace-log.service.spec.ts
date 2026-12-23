import { getConfig } from '@nest-cloud/sdk';
import { ValidationPipe } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TraceLogErrorsForm } from '../../trace-log/form/trace-log-errors.form';
import { TraceLogDetailForm } from '../../trace-log/form/trace-log-detail.form';
import { TraceLogQueryForm } from '../../trace-log/form/trace-log-query.form';
import { TraceLogService } from '../../trace-log/service/trace-log.service';
import type { LokiStream } from '../../trace-log/trace-log.types';

vi.mock('@nest-cloud/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nest-cloud/sdk')>()),
  getConfig: vi.fn(),
}));

const traceId = '4f87fad557e6318744b192840b474a4c';
const project = (message: string) =>
  Buffer.byteLength(message) + '\n' + Array.from(message).slice(0, 1200).join('');
const streams = (result: LokiStream[]) =>
  Response.json({ status: 'success', data: { resultType: 'streams', result } });
const dayMs = 86_400_000;
const toNs = (ms: number) => BigInt(ms) * 1_000_000n;

describe('TraceLogService', () => {
  beforeEach(() => {
    vi.mocked(getConfig).mockImplementation((key, fallback) =>
      key === 'TraceLogLokiUrl' ? 'http://loki:3100' : fallback,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('discovers sources from the requested V1 window only, without a default or an allowlist', async () => {
    const read = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status: 'success',
        data: {
          resultType: 'vector',
          result: ['web', 'tenant-a/应用 1', 'web', '', '   ', undefined, 'empty'].map((job) => ({
            metric: { job },
            value: [0, job === 'empty' ? '0' : '1'],
          })),
        },
      }),
    );
    vi.stubGlobal('fetch', read);
    const service = new TraceLogService();
    await expect(service.sources({ startAtMs: 10, endAtMs: 50 })).resolves.toEqual({
      jobs: ['tenant-a/应用 1', 'web'],
      configured: true,
    });
    const url = read.mock.calls[0][0] as URL;
    expect(url.pathname).toBe('/loki/api/v1/query');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      query: 'sum by (job) (count_over_time({trace_format="json_v1",job!=""} | keep job [40ms]))',
      time: '49999999',
    });
    const startAtMs = Date.now() + dayMs;
    await expect(service.sources({ startAtMs, endAtMs: startAtMs + dayMs })).resolves.toEqual({
      jobs: [],
      configured: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps file analysis available without a configured Loki server', async () => {
    vi.mocked(getConfig).mockImplementation((_key, fallback) => fallback);
    const read = vi.fn();
    vi.stubGlobal('fetch', read);
    const service = new TraceLogService();
    await expect(service.sources()).resolves.toEqual({ jobs: [], configured: false });
    await expect(service.query(traceId)).rejects.toThrow('集中日志查询尚未配置');
    expect(read).not.toHaveBeenCalled();
  });

  it('quotes a job as a single literal and avoids a discovery preflight on filtered requests', async () => {
    const read = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(streams([]))
      .mockResolvedValueOnce(streams([]));
    vi.stubGlobal('fetch', read);
    const svc = new TraceLogService();
    const job = 'demo/team 1"} |~ ".*';
    await svc.query(traceId, undefined, { job });
    await svc.errors({ job: '' });
    expect(read).toHaveBeenCalledTimes(2);
    expect((read.mock.calls[0][0] as URL).searchParams.get('query')).toContain(
      '{trace_format="json_v1",job=' + JSON.stringify(job) + '}',
    );
    expect((read.mock.calls[1][0] as URL).searchParams.get('query')).toContain(
      '{trace_format="json_v1"} | json',
    );
    expect((read.mock.calls[1][0] as URL).searchParams.get('query')).toContain('event_kind="http"');
    await expect(svc.query(traceId, undefined, { job: 'broken\nlabel' })).rejects.toThrow(
      '日志来源格式无效',
    );
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('binds previews, errors and detail lookup to the emitting job even when labels and payloads coincide', async () => {
    const timestamp = String(toNs(Date.now() - 1000));
    const message = JSON.stringify({
      traceId,
      schemaVersion: 1,
      kind: 'http',
      name: '/data',
      method: 'GET',
      status: 500,
    });
    const originals = ['alpha', 'beta'].map((job): LokiStream => ({
      stream: { job, service: 'api', instance: 'local' },
      values: [[timestamp, message]],
    }));
    const previews = originals.map(({ stream }): LokiStream => ({
      stream,
      values: [[timestamp, project(message)]],
    }));
    const read = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(streams(previews))
      .mockResolvedValueOnce(streams(previews))
      .mockResolvedValueOnce(streams([originals[1]]))
      .mockResolvedValueOnce(streams([originals[0]]));
    vi.stubGlobal('fetch', read);
    const svc = new TraceLogService();
    const { list } = await svc.query(traceId);
    expect(list.map((row) => row.job)).toEqual(['alpha', 'beta']);
    expect(list[0].entryId).not.toEqual(list[1].entryId);
    expect((await svc.errors()).list.map((row) => row.job).sort()).toEqual(['alpha', 'beta']);
    await expect(svc.detail(traceId, list[1].entryId, { job: 'alpha' })).rejects.toThrow(
      '日志标识无效',
    );
    await expect(svc.detail(traceId, list[1].entryId)).resolves.toEqual({ message });
    expect((read.mock.calls[2][0] as URL).searchParams.get('query')).toContain('job="beta"');
    await expect(svc.detail(traceId, list[1].entryId)).rejects.toThrow('该条日志已不可用');
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('can target streams without job labels separately from the default all-source search', async () => {
    const read = vi.fn<typeof fetch>().mockImplementation(async () => streams([]));
    vi.stubGlobal('fetch', read);
    const service = new TraceLogService();
    const filter = { unnamedOnly: true };
    await service.errors(filter);
    await service.query(traceId, undefined, filter);
    await service.slow({ ...filter, method: 'GET', route: '/test', thresholdMs: 100 });
    for (const [url] of read.mock.calls)
      expect((url as URL).searchParams.get('query')).toContain('job=""');
    await expect(service.query(traceId, undefined, { job: 'alpha', ...filter })).rejects.toThrow(
      '不能同时指定',
    );
    expect(read).toHaveBeenCalledTimes(3);
    const pipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    for (const value of [true, false]) {
      const meta = { type: 'query' as const, metatype: TraceLogErrorsForm };
      await expect(pipe.transform({ unnamedOnly: String(value) }, meta)).resolves.toMatchObject({
        unnamedOnly: value,
      });
    }
  });

  it('keeps the selected source on each slow sample and the nanosecond cursor', async () => {
    const job = 'qa / 服务';
    const timestamp = String(toNs(Date.now() - 1000));
    const read = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        streams([{ stream: { job }, values: [[timestamp, traceId + ' 250.5 200']] }]),
      )
      .mockResolvedValueOnce(streams([]));
    vi.stubGlobal('fetch', read);
    const svc = new TraceLogService();
    await expect(
      svc.slow({ job, thresholdMs: 200, service: 'api', method: 'GET', route: '/items' }),
    ).resolves.toEqual({
      list: [{ traceId, job, timestampNs: timestamp, durationMs: 250.5, status: 200 }],
    });
    await svc.query(traceId, timestamp, { job });
    for (const [url] of read.mock.calls)
      expect((url as URL).searchParams.get('query')).toContain('job=' + JSON.stringify(job));
    expect((read.mock.calls[0][0] as URL).searchParams.get('limit')).toBe('10');
    expect((read.mock.calls[1][0] as URL).searchParams.get('end')).toBe(
      String(BigInt(timestamp) + 1n),
    );
  });

  it('rejects malformed discovery responses and surfaces a bounded error on a failed query', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ status: 'success', data: { jobs: ['a'] } }))
        .mockResolvedValueOnce(new Response('internal details', { status: 502 })),
    );
    const svc = new TraceLogService();
    await expect(svc.sources()).rejects.toThrow('日志服务暂时不可用');
    await expect(svc.errors()).rejects.toThrow('日志服务暂时不可用');
  });

  it('joins metric vectors by job, service, method and route and orders by p95', async () => {
    const fetchLoki = vi.fn(async (url: URL) => {
      const q = url.searchParams.get('query')!;
      const metric = { job: 'a', service: 'api', verb: 'GET', endpoint: '/items' };
      const value = q.includes('quantile_over_time')
        ? 240
        : q.includes('max_over_time')
          ? 500
          : q.includes('avg_over_time')
            ? 180
            : q.includes('elapsed >= 200')
              ? 3
              : 10;
      const result = [{ metric, value: [1, String(value)] }];
      if (value !== 3) result.unshift({ metric: { ...metric, job: 'b' }, value: [1, '1'] });
      return Response.json({ status: 'success', data: { resultType: 'vector', result } });
    });
    vi.stubGlobal('fetch', fetchLoki);
    const service = new TraceLogService();
    const result = await service.ranking({
      service: 'api',
      thresholdMs: 200,
      startAtMs: 1000,
      endAtMs: 2000,
    });
    expect(result.list[0]).toEqual({
      job: 'a',
      service: 'api',
      method: 'GET',
      route: '/items',
      count: 10,
      slowCount: 3,
      averageMs: 180,
      p95Ms: 240,
      maxMs: 500,
    });
    expect(result.list[1]).toMatchObject({ job: 'b', count: 1, slowCount: 0, p95Ms: 1 });
    for (const [url] of fetchLoki.mock.calls) {
      expect(url.searchParams.get('time')).toBe('1999999999');
      expect(url.searchParams.get('query')).toContain('[1000ms]');
      expect(url.searchParams.get('query')).toContain('by (job,service,verb,endpoint)');
      expect(url.searchParams.get('query')).toContain('{trace_format="json_v1",service="api"}');
    }
  });

  it('queries arbitrary job labels, including HTTP 200 business failures and original logs', async () => {
    const timestamp = String(toNs(Date.now() - 1000));
    const message = JSON.stringify({
      schemaVersion: 1,
      traceId,
      spanId: '1'.repeat(16),
      kind: 'http',
      outcome: 'failed',
      method: 'GET',
      name: '/api/items?token=PRIVATE_QUERY',
      status: 200,
      instance: 12345,
    });
    const stream = { job: 'wzj-local', service: 'wzj-api', instance: '12345' };
    const queryLoki = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, project(message)]] }]))
      .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, project(message)]] }]))
      .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, message]] }]));
    vi.stubGlobal('fetch', queryLoki);
    const service = new TraceLogService();
    const scope = { job: 'wzj-local' };

    expect(await service.errors(scope)).toEqual({
      list: [
        {
          job: 'wzj-local',
          traceId,
          timestampNs: timestamp,
          service: 'wzj-api',
          kind: 'http',
          operation: 'GET /api/items',
          status: 200,
        },
      ],
      truncated: false,
    });
    const trace = await service.query(traceId, undefined, scope);
    expect(trace.list[0]).toMatchObject({ service: 'wzj-api', instance: '12345', message });
    expect(await service.detail(traceId, trace.list[0].entryId, scope)).toEqual({ message });

    expect(queryLoki).toHaveBeenCalledTimes(3);
    const queries = queryLoki.mock.calls.map(([url]) => (url as URL).searchParams.get('query'));
    expect(queries[0]).toContain('{trace_format="json_v1",job="wzj-local"} | json');
    expect(queries[1]).toContain('trace_id = "' + traceId + '"');
    expect(queries[2]).toContain('instance="12345"');
  });

  it('filters V1 failures, deduplicates trace IDs and omits details from summaries', async () => {
    const service = new TraceLogService();
    const stream = { service: 'api', instance: 'a' };
    const failure = {
      schemaVersion: 1,
      traceId,
      kind: 'http',
      method: 'GET',
      name: '/items?token=hidden',
      status: 500,
      outcome: 'failed',
    };
    const events = [
      failure,
      { ...failure, status: 503, httpDetails: { secret: 'x'.repeat(2000) } },
      { ...failure, traceId: 'a'.repeat(32), kind: 'queue' },
      { ...failure, traceId: 'b'.repeat(32), kind: 'method', name: 'Account.load' },
      { ...failure, schemaVersion: undefined, traceId: 'c'.repeat(32) },
      { ...failure, traceId: 'd'.repeat(32), kind: 'rpc', name: '/rpc' },
    ];
    const fetchLoki = vi.fn(async () =>
      streams([
        {
          stream,
          values: events.map((event, index) => [String(index + 1), project(JSON.stringify(event))]),
        },
      ]),
    );
    vi.stubGlobal('fetch', fetchLoki);
    const result = await service.errors();
    expect(result.list.map((x) => x.kind)).toEqual(['http']);
    expect(result.list[0]).toMatchObject({ status: 503, operation: 'GET /items' });
    expect(JSON.stringify(result)).not.toContain('hidden');
    expect((await service.errors({ kind: 'http', status: 500, service: 'api' })).list).toHaveLength(
      1,
    );
    expect((vi.mocked(fetch).mock.calls[1][0] as URL).searchParams.get('query')).toContain(
      'event_status = "500"',
    );
  });

  it('converts filter query strings and rejects bad values with the application validation pipe', async () => {
    const pipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const metadata = { type: 'query' as const, metatype: TraceLogErrorsForm };
    await expect(
      pipe.transform(
        { service: 'system-service', kind: 'http', status: '503', rangeMinutes: '120' },
        metadata,
      ),
    ).resolves.toMatchObject({
      service: 'system-service',
      kind: 'http',
      status: 503,
      rangeMinutes: 120,
    });
    for (const filters of [
      { service: 'app" |~ ".*"' },
      { kind: 'other' },
      { kind: 'method' },
      { unnamedOnly: 'not-boolean' },
      { unnamedOnly: ['true', 'false'] },
      { job: ['alpha', 'beta'] },
      { job: 'alpha\nbeta' },
      { status: '600' },
      { rangeMinutes: '1441' },
      { rangeMinutes: '30.5' },
      { rangeMinutes: ['15', '30'] },
    ]) {
      await expect(pipe.transform(filters, metadata)).rejects.toThrow('Bad Request');
    }
  });

  it('validates Unix millisecond query fields consistently on all three routes', async () => {
    const pipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    for (const metatype of [TraceLogErrorsForm, TraceLogQueryForm, TraceLogDetailForm]) {
      const metadata = { type: 'query' as const, metatype };
      const query = { traceId, entryId: 'example', startAtMs: '0', endAtMs: '1450000000000' };
      await expect(pipe.transform(query, metadata)).resolves.toMatchObject({
        startAtMs: 0,
        endAtMs: 1450000000000,
      });
      for (const badValue of ['', '1e4', '1.5', '-1', ['0', '100']]) {
        await expect(pipe.transform({ ...query, startAtMs: badValue }, metadata)).rejects.toThrow(
          'Bad Request',
        );
      }
    }
  });

  it('uses the exact historical window for errors, trace pages and raw entry lookups', async () => {
    const startAtMs = Date.now() - 7 * dayMs;
    const endAtMs = startAtMs + dayMs;
    const timeRange = { startAtMs, endAtMs };
    const timestampNs = String(toNs(endAtMs - 1));
    const original = JSON.stringify({ schemaVersion: 1, kind: 'http', traceId, status: 500 });
    const stream = { service: 'system-service', instance: 'system-service-127.0.0.1-3200' };
    const readLoki = vi
      .fn()
      .mockResolvedValueOnce(streams([{ stream, values: [[timestampNs, project(original)]] }]))
      .mockResolvedValueOnce(streams([{ stream, values: [[timestampNs, project(original)]] }]))
      .mockResolvedValueOnce(streams([]))
      .mockResolvedValueOnce(streams([{ stream, values: [[timestampNs, original]] }]));
    vi.stubGlobal('fetch', readLoki);
    const service = new TraceLogService();
    expect((await service.errors({ ...timeRange, rangeMinutes: 15 })).list).toMatchObject([
      { traceId },
    ]);
    const [entry] = (await service.query(traceId, undefined, timeRange)).list;
    await service.query(traceId, timestampNs, timeRange);
    await expect(service.detail(traceId, entry.entryId, timeRange)).resolves.toEqual({
      message: original,
    });
    const ranges = (readLoki.mock.calls as [URL][]).map(([url]) => ({
      start: url.searchParams.get('start'),
      end: url.searchParams.get('end'),
    }));
    const originalRange = { start: String(toNs(startAtMs)), end: String(toNs(endAtMs)) };
    const nextNanosecond = String(BigInt(timestampNs) + 1n);
    expect(ranges).toEqual([
      originalRange,
      originalRange,
      { ...originalRange, end: nextNanosecond },
      { start: timestampNs, end: nextNanosecond },
    ]);

    await expect(service.detail(traceId, entry.entryId)).rejects.toThrow('日志已超出查询范围');
    await expect(
      service.detail(traceId, entry.entryId, { ...timeRange, endAtMs: endAtMs - 1 }),
    ).rejects.toThrow('日志已超出查询范围');
    await expect(service.query(traceId, String(toNs(endAtMs)), timeRange)).rejects.toThrow(
      '链路分页游标无效',
    );
    expect(readLoki).toHaveBeenCalledTimes(4);
  });

  it('clamps requested end to now and returns empty windows without querying for future-only dates', async () => {
    const now = Date.now();
    const readLoki = vi.fn().mockResolvedValueOnce(streams([]));
    vi.stubGlobal('fetch', readLoki);
    const service = new TraceLogService();
    await expect(service.errors({ startAtMs: now - dayMs, endAtMs: now + dayMs })).resolves.toEqual(
      { list: [], truncated: false },
    );
    const end = BigInt((readLoki.mock.calls[0][0] as URL).searchParams.get('end')!);
    expect(end).toBeGreaterThanOrEqual(toNs(now));
    expect(end).toBeLessThanOrEqual(toNs(Date.now()));
    const future = { startAtMs: now + dayMs, endAtMs: now + 2 * dayMs };
    await expect(service.errors(future)).resolves.toEqual({ list: [], truncated: false });
    await expect(service.query(traceId, undefined, future)).resolves.toEqual({
      list: [],
      truncated: false,
    });
    expect(readLoki).toHaveBeenCalledTimes(1);
  });

  it.each([
    { startAtMs: 1 },
    { endAtMs: 1 },
    { startAtMs: 5, endAtMs: 5 },
    { startAtMs: 6, endAtMs: 5 },
    { startAtMs: -1, endAtMs: 5 },
    { startAtMs: 1, endAtMs: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects an invalid date range %j before contacting Loki', async (timeRange) => {
    const readLoki = vi.fn();
    vi.stubGlobal('fetch', readLoki);
    const service = new TraceLogService();
    await expect(service.errors(timeRange)).rejects.toThrow('日期范围无效');
    await expect(service.query(traceId, undefined, timeRange)).rejects.toThrow('日期范围无效');
    expect(readLoki).not.toHaveBeenCalled();
  });

  it('merges Loki streams by nanosecond timestamp and returns the emitting instance addresses', async () => {
    const queryLoki = vi.fn(async () =>
      Response.json({
        status: 'success',
        data: {
          resultType: 'streams',
          result: [
            {
              stream: { service: 'gateway-service', instance: 'gateway-service-127.0.0.1-3100' },
              values: [
                ['1795269821000000002', project('[2026-11-21 22:03:41] INFO  upstream complete')],
              ],
            },
            {
              stream: {
                service: 'system-service',
                instance: 'system-service-::1-3201',
                instance_address: '[fd00::1]:3201',
              },
              values: [['1795269821000000001', project('request handled'), { level: 'ERROR' }]],
            },
          ],
        },
      }),
    );
    vi.stubGlobal('fetch', queryLoki);

    const result = await new TraceLogService().query(traceId.toUpperCase());

    expect(queryLoki).toHaveBeenCalledTimes(1);
    const [url] = vi.mocked(fetch).mock.calls[0];
    expect((url as URL).searchParams.get('query')).toContain(
      `{trace_format="json_v1"} | trace_id = "${traceId}" | line_format `,
    );
    expect(result).toMatchObject({
      list: [
        { service: 'system-service', instanceAddress: '[fd00::1]:3201', level: 'ERROR' },
        { service: 'gateway-service', instanceAddress: '127.0.0.1:3100', level: 'INFO' },
      ],
      truncated: false,
    });
  });

  it('reserves method metadata in preview and loads projections only in log detail', async () => {
    const service = new TraceLogService();
    const timestamp = String(Date.now() - 2000) + '000003';
    const metadata = {
      schemaVersion: 1,
      traceId,
      spanId: '1'.repeat(16),
      kind: 'method',
      name: 'FileService.getDetail',
      parentSpanId: '2222222222222222',
      outcome: 'succeeded',
    };
    const original = JSON.stringify({
      ...metadata,
      methodDetails: {
        input: {
          state: 'captured',
          value: { id: 7, httpDetails: { sample: '中'.repeat(1300) } },
        },
      },
    });
    const stream = { service: 'middleware-service', instance: 'middleware-service-127.0.0.1-3300' };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, project(original)]] }]))
        .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, original]] }])),
    );
    const preview = (await service.query(traceId)).list[0];
    expect(preview.message).toBe(JSON.stringify(metadata));
    await expect(service.detail(traceId, preview.entryId)).resolves.toEqual({ message: original });
  });

  it('omits full details even when they appear before V1 metadata', async () => {
    const message = JSON.stringify({
      httpDetails: { responseBody: { state: 'captured', value: 'private' } },
      schemaVersion: 1,
      traceId,
    });
    const timestamp = String(toNs(Date.now() - 1000));
    const stream = { service: 'api', instance: 'web', job: 'team' };
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, project(message)]] }])),
    );
    const response = await new TraceLogService().query(traceId);
    expect(JSON.parse(response.list[0].message)).toEqual({ schemaVersion: 1, traceId });
  });

  it('rejects ambiguous nanosecond pages and overly large original entries', async () => {
    const stream = { service: 'api', instance: 'web', job: 'team' };
    const timestamp = String(toNs(Date.now() - 1000));
    const original = '🧭'.repeat(65537);
    const values = Array.from({ length: 501 }, (_, i): LokiStream['values'][number] => [
      timestamp,
      project('line ' + i),
    ]);
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(streams([{ stream, values }]))
        .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, project(original)]] }]))
        .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, original]] }])),
    );
    const service = new TraceLogService();
    await expect(service.query(traceId)).rejects.toThrow('无法完整分页');
    const { list } = await service.query(traceId);
    await expect(service.detail(traceId, list[0].entryId)).rejects.toThrow('原文超过大小上限');
  });

  it('continues fetching structural entries from the boundary timestamp without a total row cap', async () => {
    const base = BigInt(Date.now() - 2000) * 1000000n;
    const cursor = String(base + 1000n);
    const boundary = String(base + 2n);
    const stream = { service: 'rag-service', instance: 'rag-service-127.0.0.1-3400' };
    const first: LokiStream['values'] = [
      [boundary, project('boundary one')],
      [boundary, project('boundary two')],
      ...Array.from({ length: 499 }, (_, index): LokiStream['values'][number] => [
        String(base + BigInt(index + 3)),
        project('method ' + index),
      ]),
    ];
    const queryLoki = vi
      .fn()
      .mockResolvedValueOnce(streams([{ stream, values: first }]))
      .mockResolvedValueOnce(streams([{ stream, values: first.slice(0, 2) }]));
    vi.stubGlobal('fetch', queryLoki);

    const service = new TraceLogService();
    const page = await service.query(traceId, cursor);
    expect(page.nextStructureBeforeNs).toBe(boundary);
    expect(page.list).toHaveLength(499);
    const last = await service.query(traceId, page.nextStructureBeforeNs);
    expect(last.list.map(({ message }) => message)).toEqual(['boundary one', 'boundary two']);
    expect(last.nextStructureBeforeNs).toBeUndefined();
    const [nextRequest] = queryLoki.mock.calls[1];
    expect((nextRequest as URL).searchParams.get('end')).toBe(String(BigInt(boundary) + 1n));
    expect((nextRequest as URL).searchParams.get('query')).toContain('trace_format="json_v1"');
  });

  it('looks up one original from its trace, stream and timestamp using a Unicode-safe projection', async () => {
    const service = new TraceLogService();
    const timestamp = String(Date.now() - 2000) + '000003';
    const original = '多行⭐\n' + '𐐷'.repeat(1300) + '\nstack';
    const stream = { service: 'system-service', instance: 'system-service-127.0.0.1-3200' };
    const fetchLoki = vi
      .fn()
      .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, project(original)]] }]))
      .mockResolvedValueOnce(streams([{ stream, values: [[timestamp, original]] }]));
    vi.stubGlobal('fetch', fetchLoki);
    const preview = (await service.query(traceId)).list[0];
    expect(preview.message).not.toContain('stack');
    await expect(service.detail(traceId, preview.entryId)).resolves.toEqual({ message: original });
    const url = fetchLoki.mock.calls[1][0] as URL;
    expect(url.searchParams.get('start')).toBe(timestamp);
    expect(url.searchParams.get('query')).toContain(`instance="${stream.instance}"`);
  });

  it.each(['0'.repeat(32), `${traceId}\n`, 'traceId" |~ ".*"'])(
    'rejects invalid traceId before querying Loki',
    async (invalidTraceId) => {
      const queryLoki = vi.fn();
      vi.stubGlobal('fetch', queryLoki);
      await expect(new TraceLogService().query(invalidTraceId)).rejects.toThrow('traceId');
      expect(queryLoki).not.toHaveBeenCalled();
    },
  );
});
