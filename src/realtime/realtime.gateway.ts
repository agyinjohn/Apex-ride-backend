import { Inject, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, SubscribeMessage, WebSocketGateway,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { AuthUser, isSuspended } from '../common/auth';
import { REDIS } from '../common/redis.module';
import { LocationService } from './location.service';
import { RealtimeService } from './realtime.service';

/**
 * Socket.IO entry point. Clients connect with { auth: { token } }.
 * Each user joins room "user:<id>"; admins also join "admins".
 *
 * Client -> server:  driver:location {lat,lng,heading}
 * Server -> client:  trip:offer, trip:offer_expired, trip:updated, trip:driver_location, drivers:live
 */
@WebSocketGateway({ cors: { origin: true, credentials: true } })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly log = new Logger(RealtimeGateway.name);
  private readonly lastAdminBroadcast = new Map<string, number>();

  constructor(
    private readonly jwt: JwtService,
    private readonly realtime: RealtimeService,
    private readonly locations: LocationService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  afterInit(server: Server) {
    this.realtime.attach(server);
  }

  async handleConnection(socket: Socket) {
    try {
      const token = socket.handshake.auth?.token ?? socket.handshake.headers.authorization?.replace('Bearer ', '');
      const user = this.jwt.verify<AuthUser & { exp?: number }>(token);
      if (await isSuspended(this.redis, user.sub)) throw new Error('suspended');
      socket.data.user = user;
      socket.join(`user:${user.sub}`);
      if (user.role === 'ADMIN') socket.join('admins');
      // A socket must not outlive its token.
      if (user.exp) {
        const ms = user.exp * 1000 - Date.now();
        const timer = setTimeout(() => socket.disconnect(true), Math.max(0, Math.min(ms, 2_147_000_000)));
        socket.once('disconnect', () => clearTimeout(timer));
      }
    } catch {
      socket.emit('error', { message: 'Unauthorized' });
      socket.disconnect(true);
    }
  }

  handleDisconnect(socket: Socket) {
    const user: AuthUser | undefined = socket.data.user;
    if (user?.role === 'DRIVER') this.lastAdminBroadcast.delete(user.sub);
  }

  @SubscribeMessage('driver:location')
  async onDriverLocation(@ConnectedSocket() socket: Socket, @MessageBody() body: { lat: number; lng: number; heading?: number }) {
    const user: AuthUser | undefined = socket.data.user;
    if (user?.role !== 'DRIVER') return { ok: false };
    const heading = Number.isFinite(body?.heading) ? Number(body.heading) : 0;
    const point = { lat: body?.lat, lng: body?.lng, heading };
    const ok = await this.locations.update(user.sub, point);
    if (!ok) return { ok: false };

    // Relay to the passenger while a trip is active.
    const active = await this.locations.activeTrip(user.sub);
    if (active) {
      this.realtime.toUser(active.passengerId, 'trip:driver_location', {
        tripId: active.tripId, lat: point.lat, lng: point.lng, heading,
      });
    }

    // Admin live map, throttled to one update per driver every 3 seconds.
    const now = Date.now();
    if (now - (this.lastAdminBroadcast.get(user.sub) ?? 0) > 3000) {
      this.lastAdminBroadcast.set(user.sub, now);
      this.realtime.toAdmins('drivers:live', { driverId: user.sub, lat: point.lat, lng: point.lng, onTrip: !!active });
    }
    return { ok: true };
  }
}
