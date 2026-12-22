import { ConfigKeys, getConfig } from '@nest-cloud/sdk';
import { ForbiddenException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import { ConfigServiceKeys } from '../config-keys';
import type { ControlPlaneSessionRequest } from './control-plane-auth.guard';

const READ_ONLY_GRAPH_ACTIONS = new Set(['projects', 'scan', 'graph']);

function probeToken() {
  const controlToken = getConfig<string>(ConfigKeys.ControlPlaneToken, '', false);
  const token = getConfig<string>(ConfigServiceKeys.CallGraphProbeToken, '', false);
  if (!controlToken || token === controlToken || !/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(token))
    return;
  if (
    !getConfig(ConfigServiceKeys.CallGraphEnabled, true) ||
    !getConfig(ConfigServiceKeys.CallGraphProbeEnabled, false)
  )
    return;
  return token;
}

export function probeAccessEnabled(): boolean {
  return Boolean(probeToken());
}

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

/** 独立于业务服务的 Bearer 认证。只有已验证的同源控制台会话可访问观测数据。 */
export class ObservabilityGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const controller: string = Reflect.getMetadata(PATH_METADATA, context.getClass());
    if (
      controller !== 'trace-logs' &&
      controller !== 'call-graph' &&
      controller !== 'observability'
    )
      return true;

    const http = context.switchToHttp();
    const request = http.getRequest<ControlPlaneSessionRequest>();
    const response = http.getResponse<Response>();
    response.setHeader('Cache-Control', 'no-store');
    if (!request.verifiedConsoleSession) {
      throw new ForbiddenException('请配置控制面令牌，并使用同源控制台会话访问');
    }
    if (controller === 'trace-logs') {
      if (!getConfig(ConfigServiceKeys.TraceLogEnabled, true))
        throw new ForbiddenException('在线日志查询已停用');
      return true;
    }

    // 兼容升级前已通过控制台验证的会话。同一浏览器的并发请求使用同一个归属标识。
    request.session.observabilityOwner ??= digest(request.sessionID).toString('hex');
    const action: string = Reflect.getMetadata(PATH_METADATA, context.getHandler());
    if (controller === 'call-graph' && READ_ONLY_GRAPH_ACTIONS.has(action)) {
      if (action !== 'projects' && !getConfig(ConfigServiceKeys.CallGraphEnabled, true)) {
        throw new ForbiddenException('接口调用图已停用');
      }
      return true;
    }

    const token = probeToken();
    if (!token) throw new ForbiddenException('请先启用探针并配置独立的探针令牌');
    const expected = digest(token);
    if (controller === 'observability' && action === 'probe-session') {
      const supplied = request.get('X-Call-Graph-Token');
      if (!supplied || !timingSafeEqual(digest(supplied), expected)) {
        throw new ForbiddenException('探针令牌无效');
      }
      request.session.probeTokenDigest = expected.toString('hex');
      return true;
    }
    if (request.session.probeTokenDigest !== expected.toString('hex')) {
      response.setHeader('X-Probe-Authorization', 'required');
      throw new ForbiddenException('请先验证探针令牌');
    }
    return true;
  }
}
