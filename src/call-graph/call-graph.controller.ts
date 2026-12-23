import { getConfig, ProjectException, ResponseUtil } from '@nest-cloud/sdk';
import { Body, Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ConfigServiceKeys } from '../config-keys';
import type { ControlPlaneSessionRequest } from '../guards/control-plane-auth.guard';
import { EventQuery, ProjectForm, RouteForm, SessionForm, StartForm } from './forms';
import { LiveHubService } from './live-hub.service';
import { LiveSessionService } from './live-session.service';

@Controller('call-graph')
export class CallGraphController {
  constructor(
    private readonly hub: LiveHubService,
    private readonly sessions: LiveSessionService,
  ) {}

  private owner(req: ControlPlaneSessionRequest) {
    const owner = req.session?.observabilityOwner;
    if (!owner) throw new ProjectException('请先验证控制台会话', 403);
    return owner;
  }

  @Get('projects')
  projects(@Req() req: ControlPlaneSessionRequest) {
    const enabled = getConfig(ConfigServiceKeys.CallGraphEnabled, true);
    return ResponseUtil.success({
      enabled,
      list: enabled ? this.hub.projects() : [],
      activeSession: enabled ? this.sessions.activeSession(this.owner(req)) : undefined,
    });
  }

  @Post('scan')
  scan(@Body() form: ProjectForm) {
    const catalog = this.hub.catalog(form.project, form.instanceId);
    return ResponseUtil.success({
      project: form.project,
      instanceId: form.instanceId ?? undefined,
      routes: catalog.routes,
      warnings: catalog.warnings,
    });
  }

  @Post('graph')
  graph(@Body() form: RouteForm) {
    return ResponseUtil.success(this.hub.graph(form.project, form.routeId, form.instanceId));
  }

  @Post('start')
  async start(@Body() form: StartForm, @Req() req: ControlPlaneSessionRequest) {
    return ResponseUtil.success(await this.sessions.start(this.owner(req), form));
  }

  @Post('stop')
  stop(@Body() form: SessionForm, @Req() req: ControlPlaneSessionRequest) {
    return ResponseUtil.success(this.sessions.stop(this.owner(req), form.sessionId));
  }

  @Get('events')
  events(
    @Query() query: EventQuery,
    @Req() req: ControlPlaneSessionRequest,
    @Res() response: Response,
  ) {
    this.sessions.owned(this.owner(req), query.sessionId).stream(query.after, response);
  }
}
