import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import {
  TRACE_ENTRY_ID_MAX_LENGTH,
  TRACE_LOG_JOB_PATTERN,
  TRACE_LOG_QUERY,
  TRACE_TIMESTAMP_PATTERN,
} from '../constants/trace-log.constants';
import type {
  LokiStream,
  TraceLogEntry,
  TraceLogEntryIdentity,
  TraceLogPreview,
} from './trace-log.types';

export class TraceLogUtil {
  static toEntries(streams: LokiStream[]): TraceLogEntry[] {
    return streams
      .flatMap(({ stream, values }) =>
        values.map(([timestampNs, message, metadata]) => ({
          timestampNs,
          job: stream.job ?? '',
          service: stream.service ?? '',
          instance: stream.instance ?? '',
          instanceAddress: TraceLogUtil.resolveAddress(stream),
          level: metadata?.level ?? stream.level ?? null,
          message,
        })),
      )
      .sort(TraceLogUtil.compareEntries);
  }

  static compareEntries(left: TraceLogEntry, right: TraceLogEntry): number {
    const difference = BigInt(left.timestampNs) - BigInt(right.timestampNs);
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  /** 详情可能比预览大得多。截断时只保留编码器排在详情前的完整字段。 */
  static previewMessage(projected: string): string {
    const separator = projected.indexOf('\n');
    const length = projected.slice(0, separator);
    if (separator < 0 || !/^\d+$/.test(length)) return '';
    const message = projected.slice(separator + 1);
    const detail = /[,{]\s*"(?:methodDetails|httpDetails)"\s*:/.exec(message);
    if (!detail) return message;
    if (Buffer.byteLength(message) === Number(length)) {
      try {
        const data = JSON.parse(message);
        delete data.httpDetails;
        delete data.methodDetails;
        return JSON.stringify(data);
      } catch {
        return '';
      }
    }
    return detail.index ? message.slice(0, detail.index) + '}' : '{}';
  }

  static toPreviews(streams: LokiStream[]): TraceLogPreview[] {
    return TraceLogUtil.toEntries(streams).map((entry) => {
      // Loki's projection prepends the original byte length to the bounded preview.
      const entryId = Buffer.from(
        JSON.stringify([
          entry.timestampNs,
          entry.job,
          entry.service,
          entry.instance,
          TraceLogUtil.digest(entry.message),
        ]),
      ).toString('base64url');
      const level = entry.level ?? 'INFO';
      return {
        ...entry,
        message: TraceLogUtil.previewMessage(entry.message),
        level,
        entryId,
      };
    });
  }

  static decodeEntryId(entryId: string): TraceLogEntryIdentity | null {
    if (
      typeof entryId !== 'string' ||
      entryId.length > TRACE_ENTRY_ID_MAX_LENGTH ||
      !/^[a-zA-Z0-9_-]+$/.test(entryId)
    )
      return null;

    try {
      const decoded = Buffer.from(entryId, 'base64url');
      if (decoded.toString('base64url') !== entryId) return null;
      const fields: unknown = JSON.parse(decoded.toString('utf8'));
      if (!Array.isArray(fields) || fields.length !== 5) return null;
      const [timestampNs, job, service, instance, digest]: unknown[] = fields;
      if (
        typeof timestampNs !== 'string' ||
        !TRACE_TIMESTAMP_PATTERN.test(timestampNs) ||
        typeof job !== 'string' ||
        !TRACE_LOG_JOB_PATTERN.test(job) ||
        typeof service !== 'string' ||
        typeof instance !== 'string' ||
        typeof digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(digest)
      )
        return null;
      return { timestampNs, job, service, instance, digest };
    } catch {
      return null;
    }
  }

  static detailDigest(message: string): string {
    // Go's format precision counts Unicode code points, as does this slice.
    // UTF-16 下每个码位最多占两个单元，避免展开整条长原文。
    const limit = TRACE_LOG_QUERY.previewLength;
    const preview = Array.from(message.slice(0, limit * 2))
      .slice(0, limit)
      .join('');
    return TraceLogUtil.digest(Buffer.byteLength(message) + '\n' + preview);
  }

  private static digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  private static resolveAddress(stream: LokiStream['stream']): string | null {
    if (stream.instance_address) return stream.instance_address;
    const prefix = `${stream.service}-`;
    if (!stream.service || !stream.instance?.startsWith(prefix)) return null;

    // Existing Alloy targets use the registry's service-host-port instance ID.
    const match = /^(.+)-(\d{1,5})$/.exec(stream.instance.slice(prefix.length));
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return null;
    const [, host, port] = match;
    return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  }
}
