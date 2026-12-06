import { Body, Controller, Delete, Get, Inject, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { IsEmail, IsLatitude, IsLongitude, IsOptional, IsString, Length } from 'class-validator';
import { and, desc, eq } from 'drizzle-orm';
import { DB, Database } from '../db/db.module';
import { AuthUser, CurrentUser } from '../common/auth';
import { savedPlaces, trips, users } from '../db/schema';

class UpdateMeDto {
  @IsOptional() @IsString() @Length(2, 80) name?: string;
  @IsOptional() @IsEmail() email?: string;
}
class PlaceDto {
  @IsString() @Length(1, 40) label: string;
  @IsString() @Length(1, 200) address: string;
  @IsLatitude() lat: number;
  @IsLongitude() lng: number;
}

@Controller('me')
export class UsersController {
  constructor(@Inject(DB) private readonly db: Database) {}

  @Get()
  async me(@CurrentUser() u: AuthUser) {
    const [user] = await this.db.select().from(users).where(eq(users.id, u.sub));
    return {
      id: user.id, phone: user.phone, name: user.name, email: user.email, role: user.role,
      identityVerified: user.identityVerified,
      rating: user.ratingCount ? Math.round((user.ratingSum / user.ratingCount) * 100) / 100 : null,
    };
  }

  @Patch()
  async update(@CurrentUser() u: AuthUser, @Body() dto: UpdateMeDto) {
    await this.db.update(users).set(dto).where(eq(users.id, u.sub));
    return this.me(u);
  }

  /** Recent destinations for the home screen, most recent first, without duplicates. */
  @Get('recent-destinations')
  async recent(@CurrentUser() u: AuthUser) {
    const rows = await this.db.select({ address: trips.dropoffAddress, lat: trips.dropoffLat, lng: trips.dropoffLng })
      .from(trips).where(eq(trips.passengerId, u.sub)).orderBy(desc(trips.requestedAt)).limit(30);
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.address) && seen.add(r.address)).slice(0, 5);
  }

  @Get('places')
  places(@CurrentUser() u: AuthUser) {
    return this.db.select().from(savedPlaces).where(eq(savedPlaces.userId, u.sub));
  }

  @Post('places')
  async addPlace(@CurrentUser() u: AuthUser, @Body() dto: PlaceDto) {
    const [p] = await this.db.insert(savedPlaces).values({ ...dto, userId: u.sub }).returning();
    return p;
  }

  @Delete('places/:id')
  async deletePlace(@CurrentUser() u: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.db.delete(savedPlaces).where(and(eq(savedPlaces.id, id), eq(savedPlaces.userId, u.sub)));
    return { ok: true };
  }
}
