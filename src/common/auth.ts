import {
  CanActivate, ExecutionContext, Inject, Injectable, SetMetadata, UnauthorizedException,
  ForbiddenException, createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import Redis from 'ioredis';
import type { Role } from '../db/schema';
import { REDIS } from './redis.module';

export type AuthUser = { sub: string; role: Role };

export const ROLES_KEY = 'roles';
/** Restricts a route to the given roles. Routes without @Roles accept any signed-in user. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
export const PUBLIC_KEY = 'public';
/** Marks a route as reachable without a token. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest().user;
});

/**
 * Suspended accounts are listed in Redis so that tokens issued before the suspension stop
 * working at once, on every API instance, without a database read per request.
 */
export const suspendedKey = (userId: string) => `auth:suspended:${userId}`;

export async function isSuspended(redis: Redis, userId: string): Promise<boolean> {
  return (await redis.exists(suspendedKey(userId))) === 1;
}

/** Global guard: every route needs a valid JWT unless marked @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Missing token');
    try {
      req.user = this.jwt.verify<AuthUser>(header.slice(7));
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
    if (await isSuspended(this.redis, req.user.sub)) throw new ForbiddenException('Account suspended. Contact support.');

    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, targets);
    if (roles?.length && !roles.includes(req.user.role)) throw new ForbiddenException('Not allowed for this role');
    return true;
  }
}
