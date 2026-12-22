import { getConfig, ProjectException } from '@nest-cloud/sdk';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { ConfigServiceKeys } from '../config-keys';
import { CALL_GRAPH_LIMITS } from '../constants/probe-limits.constants';

/** 目录、可运行入口和解释器由部署端指定，浏览器仅传项目 ID。 */
export class CallGraphProjectConfig {
  id!: string;
  name!: string;
  directory!: string;
  entry?: string;
  framework?: 'koa' | 'nestjs';
  workerEntries?: string[];
  nodePath?: string;

  static all(): CallGraphProjectConfig[] {
    return parseCallGraphProjects(getConfig(ConfigServiceKeys.CallGraphProjects, [], false));
  }

  static resolve(id: string): CallGraphProjectConfig {
    const project = this.all().find((item) => item.id === id);
    if (!project) throw new ProjectException('项目未配置或不可访问', 403);
    try {
      const directory = realpathSync.native(project.directory);
      if (statSync(directory).isDirectory()) return { ...project, directory };
    } catch {
      // 路径和底层的文件系统错误仅属于部署端。
    }
    throw new ProjectException('请检查项目目录是否存在并可读取', 400);
  }
}

function invalid(reason: string): never {
  throw new ProjectException('CallGraphProjects ' + reason, 400);
}

function absolutePath(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
}

function relativeEntry(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/\.[cm]?[jt]s$/i.test(value) ||
    /[\0:]/.test(value) ||
    value.split(/[\\/]/).some((part) => !part || part === '..' || part === 'node_modules')
  )
    invalid('启动文件必须是项目内的相对 JS 或 TS 路径');
  return path.normalize(value).split(path.sep).join('/');
}

export function parseCallGraphProjects(value: unknown): CallGraphProjectConfig[] {
  if (value === undefined || value === '') return [];
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      invalid('必须是合法的 JSON 数组');
    }
  }
  if (!Array.isArray(value)) invalid('必须为项目数组');
  const ids = new Set<string>();
  return value.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('项目格式错误');
    const { id, name, directory, entry, framework, workerEntries, nodePath } = raw as Record<
      string,
      unknown
    >;
    if (typeof id !== 'string' || !CALL_GRAPH_LIMITS.projectId.test(id) || ids.has(id))
      invalid('项目 ID 格式无效或重复');
    ids.add(id);
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) invalid('项目名无效');
    if (!absolutePath(directory)) invalid('项目目录必须是绝对路径');
    if (framework !== undefined && framework !== 'koa' && framework !== 'nestjs')
      invalid('框架仅支持 koa 或 nestjs');
    if (
      nodePath !== undefined &&
      (!absolutePath(nodePath) || !/^node(?:\.exe)?$/i.test(path.basename(nodePath)))
    )
      invalid('nodePath 必须指向 Node.js 解释器的绝对路径');
    if (workerEntries !== undefined && !Array.isArray(workerEntries))
      invalid('workerEntries 必须是数组');
    const workers = workerEntries?.map(relativeEntry) ?? [];
    const main = entry === undefined ? undefined : relativeEntry(entry);
    if (workers.length && !main) invalid('允许启动 Worker 时必须配置 HTTP 入口');
    if (
      framework === 'nestjs' &&
      [main, ...workers].some((file) => file && !/\.[cm]?js$/i.test(file))
    )
      invalid('NestJS 启动入口必须是构建后的 JavaScript');
    if (new Set(workers).size !== workers.length || (main && workers.includes(main)))
      invalid('请移除重复的启动文件');
    return {
      id,
      name: name ?? id,
      directory,
      entry: main,
      workerEntries: workers,
      framework,
      nodePath,
    };
  });
}
