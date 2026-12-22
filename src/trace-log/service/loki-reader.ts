import { ProjectException } from '@nest-cloud/sdk';
import { HttpStatus } from '@nestjs/common';
import { TRACE_LOG_QUERY } from '../../constants/trace-log.constants';
import type { LokiLogQuery, LokiStream, TraceMetric } from '../trace-log.types';

type LokiResult<T> = { resultType: string; result: T[] };
type LokiPath = 'query' | 'query_range' | 'label/job/values';

/** 查询地址只来自部署配置。每个请求的所有并行统计共用同一地址和超时预算。 */
export class LokiReader {
  private readonly signal = AbortSignal.timeout(TRACE_LOG_QUERY.timeoutMs);

  constructor(private readonly endpoint: string) {}

  async jobs(params: { query: string; start: string; end: string }): Promise<string[]> {
    const values = await this.read<string[]>('label/job/values', params);
    if (!Array.isArray(values) || values.some((item) => typeof item !== 'string'))
      throw this.unavailable();
    return values;
  }

  async metrics(query: string, time: string): Promise<TraceMetric[]> {
    const data = await this.read<LokiResult<TraceMetric>>('query', { query, time });
    if (data?.resultType !== 'vector' || !Array.isArray(data.result)) throw this.unavailable();
    return data.result;
  }

  async logs({
    query,
    start,
    end,
    limit,
    direction = 'forward',
  }: LokiLogQuery): Promise<LokiStream[]> {
    const data = await this.read<LokiResult<LokiStream>>('query_range', {
      query,
      start,
      end,
      direction,
      limit: String(limit),
    });
    if (data?.resultType !== 'streams' || !Array.isArray(data.result)) throw this.unavailable();
    return data.result;
  }

  private async read<T>(path: LokiPath, params: Record<string, string>): Promise<T> {
    if (!this.endpoint) {
      throw new ProjectException('集中日志查询尚未配置', HttpStatus.SERVICE_UNAVAILABLE);
    }
    try {
      const url = new URL(this.endpoint);
      url.pathname = url.pathname.replace(/\/+$/, '') + '/loki/api/v1/' + path;
      url.search = new URLSearchParams(params).toString();
      const response = await fetch(url, { signal: this.signal, redirect: 'error' });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw this.unavailable();
      }
      const payload = await this.readBoundedJson<T>(response.body);
      if (payload?.status !== 'success') throw this.unavailable();
      return payload.data;
    } catch {
      // 不向浏览器返回 Loki 的内部地址、原始响应或 LogQL 文本。
      throw this.unavailable();
    }
  }

  private unavailable() {
    return new ProjectException('日志服务暂时不可用，请稍后重试', HttpStatus.SERVICE_UNAVAILABLE);
  }

  private async readBoundedJson<T>(
    body: ReadableStream<Uint8Array>,
  ): Promise<{ status: string; data: T }> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > TRACE_LOG_QUERY.maxResponseBytes) {
          await reader.cancel();
          throw this.unavailable();
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
    } finally {
      reader.releaseLock();
    }
    chunks.push(decoder.decode());
    return JSON.parse(chunks.join(''));
  }
}
