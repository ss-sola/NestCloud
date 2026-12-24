import { AppModule } from './app.module';
import { bootstrap, ConfigKeys, getConfig } from '@nest-cloud/sdk';
import { ConfigServiceConfig } from './validate.config';
import { ConfigServiceKeys } from './config-keys';
import { CONFIG_SERVICE_NAME } from './config.constants';
import { RegistryService } from './registry-center/registry.service';
import { ServiceMonitorService } from './registry-center/monitor/service-monitor.service';
import { LiveHubService } from './call-graph/live-hub.service';
import { ObservabilityGuard } from './guards/observability.guard';
import { ControlPlaneAuthGuard } from './guards/control-plane-auth.guard';
import { CONSOLE_API_PREFIX, CONSOLE_ROOT } from './constants/control-plane-session.constants';
import type { NextFunction, Request, Response } from 'express';

let liveHub: LiveHubService;

void bootstrap({
  AppModule,
  validateConfig: ConfigServiceConfig,
  liveCallGraph: {
    mode: 'local',
    service: CONFIG_SERVICE_NAME,
    requestPrefix: CONSOLE_ROOT,
    connect: (endpoint) => liveHub.connectLocal(endpoint),
  },
  configureApp: (app) => {
    // 控制台 API 复用相同的业务路由，并用独立路径约束浏览器会话 Cookie 的发送范围。
    app.use((request: Request, _response: Response, next: NextFunction) => {
      if (request.url.startsWith(CONSOLE_API_PREFIX)) {
        request.url = request.url.slice(CONSOLE_ROOT.length);
      }
      next();
    });
    const token = getConfig<string>(ConfigKeys.ControlPlaneToken, '', false);
    if (token) app.useGlobalGuards(new ControlPlaneAuthGuard(token));
    app.useGlobalGuards(new ObservabilityGuard());
    liveHub = app.get(LiveHubService);
    liveHub.install(app.getHttpServer(), {
      registry: app.get(RegistryService),
      monitor: app.get(ServiceMonitorService),
      callGraphEnabled: getConfig(ConfigServiceKeys.CallGraphEnabled, true),
    });
    app.enableShutdownHooks();
  },
});
