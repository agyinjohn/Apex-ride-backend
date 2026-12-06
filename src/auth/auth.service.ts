import {
  BadRequestException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, Logger, OnApplicationBootstrap,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import { eq } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { isDevEnv } from '../common/env';
import { suspendedKey } from '../common/auth';
import { drivers, users, Role } from '../db/schema';

export type AppKind = 'passenger' | 'driver' | 'admin';

const OTP_TTL_S = 300;
const MAX_SENDS_PER_WINDOW = 3;
const SEND_WINDOW_S = 600;
const MAX_VERIFY_ATTEMPTS = 5;

/** Normalises Ghana numbers to E.164, e.g. 0241234567 -> +233241234567. */
export function normalizeGhanaPhone(raw: string): string {
  const digits = raw.replace(/[^\d+]/g, '');
  let local: string;
  if (digits.startsWith('+233')) local = digits.slice(4);
  else if (digits.startsWith('233')) local = digits.slice(3);
  else if (digits.startsWith('0')) local = digits.slice(1);
  else local = digits;
  if (!/^[235]\d{8}$/.test(local)) throw new BadRequestException('Enter a valid Ghana phone number');
  return `+233${local}`;
}

@Injectable()
export class AuthService implements OnApplicationBootstrap {
  private readonly log = new Logger(AuthService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly jwt: JwtService,
  ) {}

  /** Rebuilds the Redis list of suspended accounts from the database (e.g. after a Redis flush). */
  async onApplicationBootstrap() {
    const rows = await this.db.select({ id: users.id }).from(users).where(eq(users.suspended, true));
    if (rows.length) await this.redis.mset(...rows.flatMap((r) => [suspendedKey(r.id), '1']));
  }

  private hash(phone: string, code: string) {
    return createHash('sha256').update(`${phone}:${code}:${process.env.JWT_SECRET}`).digest();
  }

  async requestOtp(rawPhone: string) {
    const phone = normalizeGhanaPhone(rawPhone);

    // Rate limit sends per phone number to stop SMS bombing and cost abuse.
    const sendKey = `otp:sends:${phone}`;
    const sends = await this.redis.incr(sendKey);
    if (sends === 1) await this.redis.expire(sendKey, SEND_WINDOW_S);
    if (sends > MAX_SENDS_PER_WINDOW) {
      throw new HttpException('Too many codes requested. Try again in a few minutes.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    // Only a hash is stored, so a Redis leak does not expose live codes.
    await this.redis.multi()
      .set(`otp:code:${phone}`, this.hash(phone, code).toString('hex'), 'EX', OTP_TTL_S)
      .del(`otp:attempts:${phone}`)
      .exec();

    await this.sendSms(phone, `Your Apex Ride code is ${code}. It expires in 5 minutes. Never share it.`);
    const echo = process.env.OTP_DEV_ECHO === 'true' && isDevEnv();
    return { phone, expiresInSeconds: OTP_TTL_S, ...(echo ? { devCode: code } : {}) };
  }

  async verifyOtp(rawPhone: string, code: string, app: AppKind) {
    const phone = normalizeGhanaPhone(rawPhone);
    const attemptsKey = `otp:attempts:${phone}`;
    const attempts = await this.redis.incr(attemptsKey);
    await this.redis.expire(attemptsKey, OTP_TTL_S);
    if (attempts > MAX_VERIFY_ATTEMPTS) {
      await this.redis.del(`otp:code:${phone}`); // force a new code after brute-force attempts
      throw new HttpException('Too many wrong attempts. Request a new code.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const stored = await this.redis.get(`otp:code:${phone}`);
    const given = this.hash(phone, String(code ?? ''));
    if (!stored || !timingSafeEqual(Buffer.from(stored, 'hex'), given)) {
      throw new BadRequestException('Invalid or expired code');
    }
    await this.redis.del(`otp:code:${phone}`, attemptsKey); // single use

    let [user] = await this.db.select().from(users).where(eq(users.phone, phone));
    if (!user) {
      if (app === 'admin') throw new ForbiddenException('No admin account for this number');
      const role: Role = app === 'driver' ? 'DRIVER' : 'PASSENGER';
      user = await this.db.transaction(async (tx) => {
        const [created] = await tx.insert(users).values({ phone, role }).returning();
        if (role === 'DRIVER') await tx.insert(drivers).values({ userId: created.id });
        return created;
      });
    }
    const expected: Role = app === 'driver' ? 'DRIVER' : app === 'admin' ? 'ADMIN' : 'PASSENGER';
    if (user.role !== expected) throw new ForbiddenException(`This number is registered as ${user.role.toLowerCase()}`);
    if (user.suspended) throw new ForbiddenException('Account suspended. Contact support.');

    const token = this.jwt.sign({ sub: user.id, role: user.role });
    return { token, user };
  }

  /** Swap for Hubtel, Arkesel or mNotify SMS in production. */
  private async sendSms(phone: string, message: string) {
    this.log.log(`SMS to ${phone.slice(0, 7)}***: ${isDevEnv() ? message : '[redacted]'}`);
  }
}
