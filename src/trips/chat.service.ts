import { BadRequestException, HttpException, Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import Redis from 'ioredis';
import { AuthUser } from '../common/auth';
import { REDIS } from '../common/redis.module';
import { DB, Database } from '../db/db.module';
import { tripMessages, users } from '../db/schema';
import { PushService } from '../notifications/push.service';
import { RealtimeService } from '../realtime/realtime.service';
import { TripsService } from './trips.service';

/** Chat is open from the moment a driver accepts until the trip ends. */
const CHAT_STATUSES = ['DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'];
const MAX_PER_MINUTE = 20;

/**
 * Messages between the passenger and their driver during a trip. Each message goes to the
 * other side over the socket and as a notification (they may be driving with the app in the
 * background). Messages are kept with the trip so support can review them after a complaint.
 */
@Injectable()
export class ChatService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly trips: TripsService,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
  ) {}

  async list(user: AuthUser, tripId: string) {
    await this.trips.authorized(user, tripId);
    const rows = await this.db.select().from(tripMessages).where(eq(tripMessages.tripId, tripId))
      .orderBy(asc(tripMessages.createdAt)).limit(500);
    return rows.map((m) => this.shape(m, user.sub));
  }

  async send(user: AuthUser, tripId: string, text: string) {
    if (user.role === 'ADMIN') throw new BadRequestException('Support cannot post in trip chat');
    const trip = await this.trips.authorized(user, tripId);
    if (!CHAT_STATUSES.includes(trip.status) || !trip.driverId) {
      throw new BadRequestException('Chat is available once a driver is on the way, until the trip ends');
    }
    const body = text.replace(/\s+/g, ' ').trim();
    if (!body) throw new BadRequestException('Write a message');

    const key = `chat:rate:${tripId}:${user.sub}`;
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, 60);
    if (count > MAX_PER_MINUTE) throw new HttpException('You are sending messages too quickly', 429);

    const [m] = await this.db.insert(tripMessages)
      .values({ tripId, senderId: user.sub, senderRole: user.role, body }).returning();
    const toId = user.role === 'PASSENGER' ? trip.driverId : trip.passengerId;
    this.realtime.toUser(toId, 'trip:message', this.shape(m, toId));
    this.realtime.toUser(user.sub, 'trip:message', this.shape(m, user.sub)); // the sender's other devices

    const [from] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, user.sub));
    const name = from?.name?.split(' ')[0] || (user.role === 'DRIVER' ? 'Your driver' : 'Your passenger');
    this.push.notify(toId, user.role === 'PASSENGER' ? 'DRIVER' : 'PASSENGER', {
      title: name, body: body.length > 120 ? `${body.slice(0, 117)}…` : body,
      channel: 'trips', data: { type: 'chat', tripId }, ttlSeconds: 600,
    });
    return this.shape(m, user.sub);
  }

  /** The reader opened the chat: marks the other side's messages read and tells them. */
  async markRead(user: AuthUser, tripId: string) {
    const trip = await this.trips.authorized(user, tripId);
    if (user.role === 'ADMIN') return { read: 0 };
    const read = await this.db.update(tripMessages).set({ readAt: new Date() })
      .where(and(eq(tripMessages.tripId, tripId), ne(tripMessages.senderId, user.sub), isNull(tripMessages.readAt)))
      .returning({ id: tripMessages.id });
    const otherId = user.role === 'PASSENGER' ? trip.driverId : trip.passengerId;
    if (read.length && otherId) this.realtime.toUser(otherId, 'trip:messages_read', { tripId, ids: read.map((r) => r.id) });
    return { read: read.length };
  }

  private shape(m: typeof tripMessages.$inferSelect, viewerId: string) {
    return {
      id: m.id, tripId: m.tripId, from: m.senderRole, mine: m.senderId === viewerId,
      body: m.body, readAt: m.readAt, createdAt: m.createdAt,
    };
  }
}
