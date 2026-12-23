import type { TraceDateRange, TraceLogEntry } from '../api.js';
import {
  buildTraceCallTree,
  formatTraceRequest,
  numberTraceCalls,
  traceCallStatus,
  traceNodeKind,
  type TraceCallNode,
} from './traceLogPresentation.js';

interface TraceLogExportInput {
  traceId: string;
  job?: string;
  range?: TraceDateRange;
  list: TraceLogEntry[];
  truncated: boolean;
  incompleteStructure: boolean;
}

export function buildTraceLogExport({
  traceId,
  job,
  range,
  list,
  truncated,
  incompleteStructure,
}: TraceLogExportInput) {
  const roots = buildTraceCallTree(list);
  const numbers = numberTraceCalls(roots);
  const nodes: { node: TraceCallNode; parentId: string | null }[] = roots.map((node) => ({
    node,
    parentId: null,
  }));
  for (const { node } of nodes) {
    for (const child of node.children) nodes.push({ node: child, parentId: node.id });
  }

  const calls = nodes
    .map(({ node, parentId }) => {
      const { parsed, entry, timestampNs } = node.row;
      const { fields, methodName, queueEvent, context } = parsed;
      return {
        id: node.id,
        parentId,
        sequence: numbers.get(node.id)!,
        kind: traceNodeKind(node),
        operation: methodName ?? queueEvent?.name ?? formatTraceRequest(fields) ?? context ?? null,
        service: entry.service,
        instance: entry.instance,
        instanceAddress: entry.instanceAddress,
        timestampNs,
        durationMs: fields?.durationMs ?? null,
        outcome: traceCallStatus(parsed, entry.level),
        httpStatus: fields?.status ?? null,
        missingParent: node.missingParent ?? false,
        entryIds: node.logs.map((log) => log.entryId),
      };
    })
    .sort((left, right) => left.sequence - right.sequence);

  return {
    schemaVersion: 1,
    traceId,
    job: job ?? null,
    dateRange:
      range?.startDate && range.endDate
        ? { startDate: range.startDate, endDate: range.endDate }
        : null,
    truncated,
    incompleteStructure,
    calls,
    logs: list,
  };
}

// 单条链路可能包含大量调用和关联日志。分块编码避免将整份导出拼成一个超长字符串。
const EXPORT_CHUNK_CHARS = 256 * 1024;

export function buildTraceLogFile(input: TraceLogExportInput) {
  const { calls, logs, ...metadata } = buildTraceLogExport(input);
  const parts: BlobPart[] = [JSON.stringify(metadata, null, 2).slice(0, -2)];
  function appendRows(name: string, rows: readonly unknown[]) {
    parts.push(',\n  "' + name + '": [');
    let chunk = '';
    for (const [index, row] of rows.entries()) {
      chunk += (index ? ',\n    ' : '\n    ') + JSON.stringify(row);
      if (chunk.length >= EXPORT_CHUNK_CHARS) {
        parts.push(new Blob([chunk]));
        chunk = '';
      }
    }
    parts.push(chunk, '\n  ]');
  }
  appendRows('calls', calls);
  appendRows('logs', logs);
  parts.push('\n}\n');
  return new Blob(parts, { type: 'application/json' });
}

export function downloadTraceLog(input: TraceLogExportInput) {
  const url = URL.createObjectURL(buildTraceLogFile(input));
  const link = document.createElement('a');
  link.href = url;
  link.download = `trace-${input.traceId}.json`;
  link.hidden = true;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
