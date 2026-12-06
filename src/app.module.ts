import { Controller, Get, Inject, Module, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ScheduleModule } from '@nestjs/schedule';
import { AdminController } from './admin/admin.controller';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { AuthGuard, Public } from './common/auth';
import { REDIS, RedisModule } from './common/redis.module';
import { DbModule, PG_POOL } from './db/db.module';
import { DispatchModule } from './dispatch/dispatch.module';
import { DriversController } from './drivers/drivers.controller';
import { AdminDocumentsController } from './drivers/admin-documents.controller';
import { DocumentsService } from './drivers/documents.service';
import { NotificationsModule } from './notifications/notifications.module';
import { PaymentsModule } from './payments/payments.module';
import { PricingModule } from './pricing/pricing.module';
import { RealtimeModule } from './realtime/realtime.module';
import { SchedulerService } from './scheduler/scheduler.service';
import { TripsModule } from './trips/trips.module';
import { UsersController } from './users/users.controller';

@Public()
@Controller('health')
class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(REDIS) private readonly redis: Redis) {}

  /** Liveness and readiness: checks PostgreSQL and Redis, returns 503 if either is down. */
  @Get()
  async health() {
    const probe = async (fn: () => Promise<unknown>) => {
      try {
        await withTimeout(fn(), 2000);
        return 'up';
      } catch {
        return 'down';
      }
    };
    const [db, redis] = await Promise.all([probe(() => this.pool.query('select 1')), probe(() => this.redis.ping())]);
    const body = { ok: db === 'up' && redis === 'up', service: 'apex-ride-backend', db, redis, time: new Date().toISOString() };
    if (!body.ok) throw new ServiceUnavailableException(body);
    return body;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}

@Module({
  imports: [
    JwtModule.register({
      global: true,
      secret: process.env.JWT_SECRET,
      signOptions: { expiresIn: Number(process.env.JWT_TTL_SECONDS ?? 86400) },
    }),
    ScheduleModule.forRoot(),
    DbModule,
    RedisModule,
    RealtimeModule,
    NotificationsModule,
    PricingModule,
    PaymentsModule,
    DispatchModule,
    TripsModule,
  ],
  controllers: [HealthController, AuthController, UsersController, DriversController, AdminController, AdminDocumentsController],
  providers: [AuthService, SchedulerService, DocumentsService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
