import { validateConfig } from '@nest-cloud/sdk';
import { parse } from 'dotenv';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfigServiceConfig } from '../validate.config';

const example = parse(readFileSync('.env.example'));
function validate(overrides: Record<string, unknown>) {
  return validateConfig(ConfigServiceConfig, { ...example, ...overrides });
}
beforeEach(() => {
  vi.stubEnv('ControlPlaneToken', '');
  vi.stubEnv('RegistryUrl', undefined);
});
afterEach(() => vi.unstubAllEnvs());

it('部署示例无需项目路径即可启动，默认按需监听五分钟', () => {
  const config = validate({});
  expect(config.TraceLogLokiUrl).toBeUndefined();
  expect(config.TraceLogEnabled).toBe(true);
  expect(config.CallGraphEnabled).toBe(true);
  expect(config.CallGraphMaxCallsPerRequest).toBe(1000);
  expect(config.CallGraphSessionTimeoutMs).toBe(300000);
});

it('通过 SDK 配置快照加载 Loki 地址和监听限额', () => {
  const config = validate({
    TraceLogLokiUrl: ' http://loki:3100 ',
    CallGraphMaxCallsPerRequest: '0',
    CallGraphMaxSnapshotValuesPerCall: '12',
  });
  expect(config.TraceLogLokiUrl).toBe('http://loki:3100');
  expect(config.CallGraphMaxCallsPerRequest).toBe(0);
  expect(config.CallGraphMaxSnapshotValuesPerCall).toBe(12);
});

it.each([
  ['ServiceMonitorIntervalMs', '4999'],
  ['ServiceMonitorIntervalMs', '300001'],
  ['TraceLogLokiUrl', 'file:///logs'],
  ['TraceLogLokiUrl', 'https://reader@loki.invalid'],
  ['CallGraphMaxCallsPerRequest', '-1'],
  ['CallGraphMaxSnapshotValuesPerCall', '200000'],
  ['CallGraphSessionTimeoutMs', '999999999'],
])('部署配置拒绝无效的 %s', (key, value) => {
  expect(() => validate({ [key]: value })).toThrow(key);
});
