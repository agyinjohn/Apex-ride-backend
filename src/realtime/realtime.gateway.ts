import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayInit, SubscribeMessage, WebSocketGateway,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { AuthUser } from '../common/auth';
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
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly log = new Logger(RealtimeGateway.name);
  private readonly lastAdminBroadcast = new Map<string, number>();

  constructor(
    private readonly jwt: JwtService,
    private readonly realtime: RealtimeService,
    private readonly locations: LocationService,
  ) {}

  afterInit(server: Server) {
    this.realtime.attach(server);
  }

  handleConnection(socket: Socket) {
    try {
      const token = socket.handshake.auth?.token ?? socket.handshake.headers.authorization?.replace('Bearer ', '');
      const user = this.jwt.verify<AuthUser>(token);
      socket.data.user = user;
      socket.join(`user:${user.sub}`);
      if (user.role === 'ADMIN') socket.join('admins');
    } catch {
      socket.emit('error', { message: 'Unauthorized' });
      socket.disconnect(true);
    }
  }

  @SubscribeMessage('driver:location')
  async onDriverLocation(@ConnectedSocket() socket: Socket, @MessageBody() body: { lat: number; lng: number; heading?: number }) {
    const user: AuthUser | undefined = socket.data.user;
    if (user?.role !== 'DRIVER') return { ok: false };
    const ok = await this.locations.update(user.sub, body);
    if (!ok) return { ok: false };

    // Relay to the passenger while a trip is active.
    const active = await this.locations.activeTrip(user.sub);
    if (active) {
      this.realtime.toUser(active.passengerId, 'trip:driver_location', {
        tripId: active.tripId, lat: body.lat, lng: body.lng, heading: body.heading ?? 0,
      });
    }

    // Admin live map, throttled to one update per driver every 3 seconds.
    const now = Date.now();
    if (now - (this.lastAdminBroadcast.get(user.sub) ?? 0) > 3000) {
      this.lastAdminBroadcast.set(user.sub, now);
      this.realtime.toAdmins('drivers:live', { driverId: user.sub, lat: body.lat, lng: body.lng, onTrip: !!active });
    }
    return { ok: true };
  }
}
