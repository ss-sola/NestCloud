import { getConfig, ProjectException, ResponseUtil } from '@nest-cloud/sdk';
import { Body, Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ConfigServiceKeys } from '../config-keys';
import { DEFAULT_PROBE_LIMITS } from '../constants/probe-limits.constants';
import type { ControlPlaneSessionRequest } from '../guards/control-plane-auth.guard';
import { probeAccessEnabled } from '../guards/observability.guard';
import { EventQuery, ProjectForm, RouteForm, SessionForm, StartForm } from './forms';
import { ProbeProcessService } from './probe-process.service';
import { ProjectAnalysisService } from './project-analysis.service';
import { CallGraphProjectConfig } from './project-config';

@Controller('call-graph')
export class CallGraphController {
  constructor(
    private readonly analysis: ProjectAnalysisService,
    private readonly probes: ProbeProcessService,
  ) {}

  private owner(req: ControlPlaneSessionRequest) {
    const owner = req.session.observabilityOwner;
    if (!owner) throw new ProjectException('请先验证控制台会话', 403);
    return owner;
  }

  @Get('projects')
  projects(@Req() req: ControlPlaneSessionRequest) {
    const enabled = getConfig(ConfigServiceKeys.CallGraphEnabled, true);
    const probeEnabled = probeAccessEnabled();
    const list = enabled
      ? CallGraphProjectConfig.all().map(({ id, name, entry }) => ({
          id,
          name,
          probeEnabled: probeEnabled && Boolean(entry),
        }))
      : [];
    const activeSession = probeEnabled ? this.probes.activeSession(this.owner(req)) : undefined;
    return ResponseUtil.success({ enabled, probeEnabled, list, activeSession });
  }

  @Post('scan')
  async scan(@Body() form: ProjectForm) {
    const catalog = await this.analysis.scan(form.project);
    return ResponseUtil.success({ ...catalog, project: form.project });
  }

  @Post('graph')
  async graph(@Body() form: RouteForm) {
    return ResponseUtil.success(await this.analysis.graph(form.project, form.routeId));
  }

  @Post('start')
  async start(@Body() form: StartForm, @Req() req: ControlPlaneSessionRequest) {
    const owner = this.owner(req);
    this.probes.assertAvailable();
    const target = await this.analysis.target(form.project, form.routeId);
    return ResponseUtil.success(
      this.probes.start(owner, target, {
        maxCallsPerRequest: getConfig(
          ConfigServiceKeys.CallGraphMaxCallsPerRequest,
          DEFAULT_PROBE_LIMITS.maxCallsPerRequest,
        ),
        maxSnapshotValuesPerCall: getConfig(
          ConfigServiceKeys.CallGraphMaxSnapshotValuesPerCall,
          DEFAULT_PROBE_LIMITS.maxSnapshotValuesPerCall,
        ),
      }),
    );
  }

  @Post('stop')
  async stop(@Body() form: SessionForm, @Req() req: ControlPlaneSessionRequest) {
    return ResponseUtil.success(await this.probes.stop(this.owner(req), form.sessionId));
  }

  @Get('events')
  events(
    @Query() query: EventQuery,
    @Req() req: ControlPlaneSessionRequest,
    @Res() response: Response,
  ) {
    this.probes.owned(this.owner(req), query.sessionId).stream(query.after, response);
  }
}
