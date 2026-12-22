import { validateConfig } from '@nest-cloud/sdk';
import { parse } from 'dotenv';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CallGraphProjectConfig } from '../call-graph/project-config';
import { ConfigServiceConfig } from '../validate.config';

const example = parse(readFileSync('.env.example'));
function validate(overrides: Record<string, unknown>) {
  return validateConfig(ConfigServiceConfig, { ...example, ...overrides });
}
beforeEach(() => {
  vi.stubEnv('ControlPlaneToken', '');
  vi.stubEnv('ServiceMonitorToken', '');
  vi.stubEnv('RegistryUrl', undefined);
});
afterEach(() => vi.unstubAllEnvs());

it('部署示例支持无日志服务器与无项目的启动方式，默认不开启执行', () => {
  const config = validate({});
  expect(config.TraceLogLokiUrl).toBeUndefined();
  expect(config.TraceLogEnabled).toBe(true);
  expect(config.CallGraphProbeEnabled).toBe(false);
  expect(config.CallGraphProjects).toEqual([]);
  expect(config.CallGraphMaxCallsPerRequest).toBe(1000);
  expect(config.CallGraphSessionTimeoutMs).toBe(1800000);
});

it('通过 SDK 配置快照加载项目、Loki 地址和探针限额', () => {
  const config = validate({
    TraceLogLokiUrl: ' http://loki:3100 ',
    CallGraphProjects: JSON.stringify([
      { id: 'local', directory: process.cwd(), entry: 'dist/main.js', framework: 'nestjs' },
    ]),
    CallGraphMaxCallsPerRequest: '0',
    CallGraphMaxSnapshotValuesPerCall: '12',
  });
  expect(config.TraceLogLokiUrl).toBe('http://loki:3100');
  expect(config.CallGraphMaxCallsPerRequest).toBe(0);
  expect(config.CallGraphMaxSnapshotValuesPerCall).toBe(12);
  expect(CallGraphProjectConfig.all()).toMatchObject([
    { id: 'local', entry: 'dist/main.js', workerEntries: [] },
  ]);
});

it.each([
  ['TraceLogLokiUrl', 'file:///logs'],
  ['TraceLogLokiUrl', 'https://reader@loki.invalid'],
  ['CallGraphProjects', '[{"id":"outside","directory":"../src"}]'],
  ['CallGraphProbeToken', 'too-short'],
  ['CallGraphMaxCallsPerRequest', '-1'],
  ['CallGraphMaxSnapshotValuesPerCall', '200000'],
  ['CallGraphAnalysisIdleMs', '1'],
  ['CallGraphSessionTimeoutMs', '999999999'],
])('部署配置拒绝无效的 %s', (key, value) => {
  expect(() => validate({ [key]: value })).toThrow(key);
});
