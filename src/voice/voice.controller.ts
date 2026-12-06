import { Body, Controller, ForbiddenException, Headers, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../common/auth';
import { VoiceProvider, VoiceService } from './voice.service';

/**
 * Webhooks for the voice provider. Point the Apex number's voice callback at
 * `${PUBLIC_API_URL}/voice/<provider>/inbound?token=<VOICE_WEBHOOK_TOKEN>`.
 */
@Public()
@Controller('voice')
export class VoiceController {
  constructor(private readonly voice: VoiceService) {}

  @Post(':provider/inbound')
  @HttpCode(200)
  async inbound(
    @Param('provider') provider: string, @Query('token') token: string, @Body() body: Record<string, string>,
    @Req() req: Request, @Res() res: Response, @Headers('x-twilio-signature') signature?: string,
  ) {
    const p = this.check(provider, token, body, req, signature);
    const digitsUrl = `${this.base()}/voice/${p}/digits?token=${encodeURIComponent(token)}`;
    res.type('application/xml').send(await this.voice.inbound(p, body ?? {}, digitsUrl));
  }

  @Post(':provider/digits')
  @HttpCode(200)
  async digits(
    @Param('provider') provider: string, @Query('token') token: string, @Body() body: Record<string, string>,
    @Req() req: Request, @Res() res: Response, @Headers('x-twilio-signature') signature?: string,
  ) {
    const p = this.check(provider, token, body, req, signature);
    res.type('application/xml').send(await this.voice.digits(p, body ?? {}));
  }

  private base() {
    return (process.env.PUBLIC_API_URL ?? '').replace(/\/$/, '');
  }

  private check(provider: string, token: string, body: Record<string, string>, req: Request, signature?: string): VoiceProvider {
    if (!this.voice.enabled || !this.voice.verify(provider, token, `${this.base()}${req.originalUrl}`, body ?? {}, signature)) {
      throw new ForbiddenException();
    }
    return provider as VoiceProvider;
  }
}
