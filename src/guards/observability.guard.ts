import { getConfig } from '@nest-cloud/sdk';
import { ForbiddenException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { ConfigServiceKeys } from '../config-keys';
import type { ControlPlaneSessionRequest } from './control-plane-auth.guard';

/** 观测数据与实时监听仅可通过同源控制台会话访问。业务服务的鉴权独立于浏览器。 */
export class ObservabilityGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const route: string = Reflect.getMetadata(PATH_METADATA, context.getClass());
    if (route !== 'trace-logs' && route !== 'call-graph') return true;

    const http = context.switchToHttp();
    const request = http.getRequest<ControlPlaneSessionRequest>();
    http.getResponse<Response>().setHeader('Cache-Control', 'no-store');
    if (!request.verifiedConsoleSession)
      throw new ForbiddenException('请配置控制面令牌，并使用同源控制台会话访问');
    if (route === 'trace-logs') {
      if (!getConfig(ConfigServiceKeys.TraceLogEnabled, true))
        throw new ForbiddenException('在线日志查询已停用');
      return true;
    }
    const action = Reflect.getMetadata(PATH_METADATA, context.getHandler());
    if (action !== 'projects' && !getConfig(ConfigServiceKeys.CallGraphEnabled, true))
      throw new ForbiddenException('接口调用图已停用');
    request.session.observabilityOwner ??= createHash('sha256')
      .update(request.sessionID)
      .digest('hex');
    return true;
  }
}
