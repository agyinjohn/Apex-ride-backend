import { BadRequestException, Body, Controller, Delete, HttpCode, Inject, Post } from '@nestjs/common';
import { IsIn, IsString, Length } from 'class-validator';
import { and, asc, eq, sql } from 'drizzle-orm';
import { AuthUser, CurrentUser } from '../common/auth';
import { DB, Database } from '../db/db.module';
import { deviceTokens } from '../db/schema';

const MAX_DEVICES_PER_USER = 5;

class RegisterDeviceDto {
  @IsString() @Length(20, 4096) token: string;
  @IsIn(['android', 'ios', 'web']) platform: string;
}

class RemoveDeviceDto {
  @IsString() @Length(1, 4096) token: string;
}

/** Push notification tokens for the signed-in user's app installs. */
@Controller('me/devices')
export class DevicesController {
  constructor(@Inject(DB) private readonly db: Database) {}

  /** Registers this install. A token moves to whoever signed in on the device most recently. */
  @Post()
  @HttpCode(204)
  async register(@CurrentUser() user: AuthUser, @Body() dto: RegisterDeviceDto) {
    if (user.role !== 'PASSENGER' && user.role !== 'DRIVER') throw new BadRequestException('Push is only for the mobile apps');
    await this.db.transaction(async (tx) => {
      await tx.insert(deviceTokens)
        .values({ userId: user.sub, token: dto.token, app: user.role, platform: dto.platform })
        .onConflictDoUpdate({
          target: deviceTokens.token,
          set: { userId: user.sub, app: user.role, platform: dto.platform, updatedAt: sql`now()` },
        });
      // Keep the most recent few; old installs stop getting pushes.
      const rows = await tx.select({ id: deviceTokens.id }).from(deviceTokens)
        .where(eq(deviceTokens.userId, user.sub)).orderBy(asc(deviceTokens.updatedAt));
      for (const r of rows.slice(0, Math.max(0, rows.length - MAX_DEVICES_PER_USER))) {
        await tx.delete(deviceTokens).where(eq(deviceTokens.id, r.id));
      }
    });
  }

  /** Called on sign-out so the device stops getting this user's notifications. */
  @Delete()
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Body() dto: RemoveDeviceDto) {
    await this.db.delete(deviceTokens).where(and(eq(deviceTokens.userId, user.sub), eq(deviceTokens.token, dto.token)));
  }
}
