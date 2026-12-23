import { describe, expect, it } from 'vitest';
import { FileTraceIndex, maxImportBytes } from '../../../console/trace-log/file-index';

const traceId = 'a'.repeat(32);
const job = '研发 / 课堂';
const service = 'course-service';
const event = {
  schemaVersion: 1,
  traceId,
  spanId: '1'.repeat(16),
  parentSpanId: null,
  instance: '1',
  job,
  service,
  name: '/courses/:id',
  kind: 'http',
  method: 'GET',
  status: 200,
  startedAtMs: new Date(2024, 2, 1, 10, 1, 3).getTime(),
  durationMs: 2580,
  outcome: 'succeeded',
};
function record(fields: object = {}) {
  return JSON.stringify({ ...event, ...fields });
}

describe('本地日志文件索引', () => {
  it('来源建议只包含所选日期内有事件的非空名称，不丢弃未标记的日志', async () => {
    const index = await FileTraceIndex.load([
      new File(
        [
          [
            record({ job: 'first' }),
            record({ job: undefined }),
            record({ job: 'second', startedAtMs: new Date(2024, 2, 2, 10).getTime() }),
            record({
              job: 'first',
              kind: 'method',
              startedAtMs: new Date(2024, 2, 3, 10).getTime(),
            }),
          ].join('\n'),
        ],
        'jobs.jsonl',
      ),
    ]);
    expect(index.summary().jobs).toEqual(['first', 'second']);
    expect(index.page(0, 10, {}).total).toBe(3);
    const date = (day: string) => index.sources({ startDate: day, endDate: day });
    expect(date('2024-03-01')).toEqual(['first']);
    expect(date('2024-03-02')).toEqual(['second']);
    expect(date('2024-03-03')).toEqual(['first']);
    expect(date('2024-03-04')).toEqual([]);
  });
  it('多文件合并同一来源的链路，按来源切分同名 ID，错误列表仅包含失败 HTTP', async () => {
    const first = record({ outcome: 'failed', httpDetails: { params: { value: '敏感参数' } } });
    const method = record({
      name: 'Course.read',
      kind: 'method',
      spanId: '2'.repeat(16),
      parentSpanId: event.spanId,
      outcome: 'failed',
      durationMs: 200,
      methodDetails: { input: { state: 'captured', value: [7] } },
    });
    const other = record({ job: '线上', status: 503, outcome: 'failed', durationMs: 1400 });
    const index = await FileTraceIndex.load([
      new File(['\uFEFF' + first + '\r\n坏行\n' + other + '\n'], 'a.log'),
      new File(
        [
          method +
            '\n' +
            record({ schemaVersion: 0 }) +
            '\n' +
            record({ kind: 'method', traceId: 'b'.repeat(32), outcome: 'failed' }),
        ],
        'b.jsonl',
      ),
    ]);
    expect(index.summary()).toMatchObject({ traces: 3, events: 4, skipped: 2 });
    expect(index.page(1, 2, {})).toMatchObject({ total: 3, list: [{ traceId: 'b'.repeat(32) }] });
    expect(index.page(0, 2, {}).list[0]).not.toHaveProperty('locations');
    expect(index.page(0, 10, { job }).total).toBe(2);
    expect(index.page(0, 10, { job, startDate: '2024-03-02', endDate: '2024-03-03' }).total).toBe(
      0,
    );
    expect(index.page(0, 10, { job, startDate: '2024-03-01', endDate: '2024-03-01' }).total).toBe(
      2,
    );
    expect(index.errors({}).list.map((item) => item.status)).toEqual([200, 503]);
    expect(index.errors({ job: '线上', service, status: 503 }).list).toHaveLength(1);
    expect(index.errors({ status: 401 }).list).toHaveLength(0);
    expect((await index.query(traceId, {})).list).toHaveLength(3);
    const { list } = await index.query(traceId.toUpperCase(), { job });
    expect(list).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain('Details');
    expect(await index.detail(traceId, list[0].entryId, { job })).toEqual({ message: method });
    expect(await index.detail(traceId, list[1].entryId, { job })).toEqual({ message: first });
    await expect(index.detail(traceId, list[1].entryId, { job: '线上' })).rejects.toThrow('未找到');
    await expect(
      index.detail(traceId, list[1].entryId, {
        job,
        startDate: '2024-03-02',
        endDate: '2024-03-03',
      }),
    ).rejects.toThrow('未找到');
    await expect(index.detail(traceId, '9', { job })).rejects.toThrow('未找到');
  });

  it('按接口、来源统计请求，阈值包含边界并保留 P95 的插值', async () => {
    const rows = [100, 200, 400, 500].map((durationMs, i) =>
      record({ traceId: String(i + 1).repeat(32), durationMs }),
    );
    rows.push(
      record({ job: '生产', durationMs: 1234 }),
      record({ kind: 'method' }),
      record({ context: 'GlobalExceptionFilter' }),
    );
    const index = await FileTraceIndex.load([new File([rows.join('\n')], 'all.jsonl')]);
    expect(index.ranking({ thresholdMs: 400 })).toHaveLength(2);
    const [route] = index.ranking({ job, thresholdMs: 400 });
    expect(route).toMatchObject({ count: 4, averageMs: 300, p95Ms: 485, maxMs: 500, slowCount: 2 });
    expect(index.slow({ thresholdMs: 400 }, route).map((item) => item.durationMs)).toEqual([
      500, 400,
    ]);
  });

  it('跨块 UTF-8、CRLF 及末行无换行时仍按原字节读取入参', async () => {
    const line = record({ job: undefined, methodDetails: { input: { value: '入参' } } });
    const offset = 2 * 1024 * 1024 - Buffer.byteLength(line.slice(0, line.indexOf('入参'))) - 1;
    const file = new File([' '.repeat(offset), line, '\r\n', line], 'large.jsonl');
    const index = await FileTraceIndex.load([file]);
    const { list } = await index.query(traceId, { job: '' });
    expect(list).toHaveLength(2);
    for (const row of list)
      expect((await index.detail(traceId, row.entryId, { job: '' })).message.trim()).toBe(line);
  });

  it('按多文件总大小限制导入，拒绝没有可用 V1 记录的文件组', async () => {
    const file = new File([record()], 'file.jsonl');
    Object.defineProperty(file, 'size', { value: maxImportBytes });
    await expect(FileTraceIndex.load([file, new File(['a'], 'extra.log')])).rejects.toThrow(
      '500 MiB',
    );
    await expect(FileTraceIndex.load([new File(['bad\n{}\n'], 'invalid.log')])).rejects.toThrow(
      'TraceEvent V1',
    );
  });
});
