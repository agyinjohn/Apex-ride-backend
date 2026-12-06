import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ScheduleModule } from '@nestjs/schedule';
import { AdminController } from './admin/admin.controller';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { AuthGuard, Public } from './common/auth';
import { RedisModule } from './common/redis.module';
import { DbModule } from './db/db.module';
import { DispatchModule } from './dispatch/dispatch.module';
import { DriversController } from './drivers/drivers.controller';
import { PaymentsModule } from './payments/payments.module';
import { PricingModule } from './pricing/pricing.module';
import { RealtimeModule } from './realtime/realtime.module';
import { SchedulerService } from './scheduler/scheduler.service';
import { TripsModule } from './trips/trips.module';
import { UsersController } from './users/users.controller';

@Public()
@Controller('health')
class HealthController {
  @Get()
  health() {
    return { ok: true, service: 'apex-ride-backend', time: new Date().toISOString() };
  }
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
    PricingModule,
    PaymentsModule,
    DispatchModule,
    TripsModule,
  ],
  controllers: [HealthController, AuthController, UsersController, DriversController, AdminController],
  providers: [AuthService, SchedulerService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
