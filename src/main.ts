import 'dotenv/config';
import 'reflect-metadata';
import { Logger, ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import type { ServerOptions } from 'socket.io';
import { AppModule } from './app.module';
import { SmsService } from './notifications/sms.service';
import { VoiceService } from './voice/voice.service';
import { isDevEnv } from './common/env';
import { AllExceptionsFilter } from './common/pg-exception.filter';

/** Socket.IO over Redis pub/sub, so events reach users connected to any API instance. */
class RedisIoAdapter extends IoAdapter {
  private adapter?: ReturnType<typeof createAdapter>;

  async connect() {
    const pub = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
    const sub = pub.duplicate();
    this.adapter = createAdapter(pub, sub);
  }

  createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, options);
    if (this.adapter) server.adapter(this.adapter);
    return server;
  }
}

function checkConfig() {
  const secret = process.env.JWT_SECRET ?? '';
  if (!secret) throw new Error('JWT_SECRET is required');
  // Outside development and test, refuse weak or example secrets. A missing NODE_ENV counts as production.
  if (!isDevEnv() && (secret.length < 32 || secret.startsWith('change-me'))) {
    throw new Error('JWT_SECRET must be a long random value (at least 32 characters) outside development');
  }
  if (!isDevEnv() && process.env.DEMO_MODE === 'true') Logger.warn('DEMO_MODE is ignored outside development', 'Bootstrap');
  const smsProblems = new SmsService().configProblems();
  if (smsProblems.length) throw new Error(`SMS is not configured: ${smsProblems.join('; ')}`);
  const voiceProblems = new VoiceService(null as never, null as never).configProblems();
  if (voiceProblems.length) throw new Error(`Masked calls are not configured: ${voiceProblems.join('; ')}`);
  if (!process.env.VOICE_PROVIDER) Logger.warn('VOICE_PROVIDER is not set; in-app calls are disabled (chat still works)', 'Bootstrap');
  if (!isDevEnv() && !process.env.PAYSTACK_SECRET_KEY) Logger.warn('PAYSTACK_SECRET_KEY is not set; wallet payments are disabled', 'Bootstrap');
  if (!process.env.FCM_SERVICE_ACCOUNT && !process.env.FCM_SERVICE_ACCOUNT_FILE) {
    Logger.warn('FCM_SERVICE_ACCOUNT is not set; push notifications are disabled', 'Bootstrap');
  }
  for (const name of ['DATABASE_URL', 'REDIS_URL']) {
    if (!process.env[name]) Logger.warn(`${name} is not set; using the local default`, 'Bootstrap');
  }
}

async function bootstrap() {
  checkConfig();
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableCors({ origin: (process.env.CORS_ORIGINS ?? '').split(',').filter(Boolean), credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter(app.get(HttpAdapterHost).httpAdapter));
  app.enableShutdownHooks();

  const io = new RedisIoAdapter(app);
  await io.connect();
  app.useWebSocketAdapter(io);

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  Logger.log(`Apex Ride API listening on :${port}`, 'Bootstrap');
}

bootstrap();
