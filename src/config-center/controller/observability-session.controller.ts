import { Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { ControlPlaneSessionRequest } from '../../guards/control-plane-auth.guard';

@Controller('observability')
export class ObservabilitySessionController {
  /** 令牌由 ObservabilityGuard 校验，确认会话落库后再接受启动请求。 */
  @Post('probe-session')
  @HttpCode(HttpStatus.NO_CONTENT)
  async authorize(@Req() request: ControlPlaneSessionRequest): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      request.session.save((error) => (error ? reject(error) : resolve()));
    });
  }
}
