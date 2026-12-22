import { FileTraceIndex } from './file-index.js';
import type { FileCommand } from './file-source.js';

let source: FileTraceIndex | undefined;
async function execute(id: number, command: FileCommand) {
  if (command.action === 'load') {
    source = await FileTraceIndex.load(command.files, (percent) => postMessage({ id, percent }));
    return source.summary();
  }
  if (!source) throw new Error('日志文件尚未加载。');
  switch (command.action) {
    case 'sources':
      return source.sources(command.range);
    case 'page':
      return source.page(command.page, command.size, command.scope);
    case 'errors':
      return source.errors(command.filters);
    case 'ranking':
      return source.ranking(command.filters);
    case 'slow':
      return source.slow(command.filters, command.route);
    case 'query':
      return source.query(command.traceId, command.scope);
    case 'detail':
      return source.detail(command.traceId, command.entryId, command.scope);
  }
}

self.onmessage = async (event: MessageEvent<{ id: number; command: FileCommand }>) => {
  const { id, command } = event.data;
  try {
    const result = await execute(id, command);
    postMessage({ id, result });
  } catch (error) {
    postMessage({ id, error: error instanceof Error ? error.message : '日志文件读取失败。' });
  }
};
