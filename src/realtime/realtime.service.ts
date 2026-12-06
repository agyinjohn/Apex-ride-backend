import { Injectable } from '@nestjs/common';
import type { Server } from 'socket.io';

/** Thin emitter so any module can push events without depending on the gateway. */
@Injectable()
export class RealtimeService {
  private server?: Server;

  attach(server: Server) {
    this.server = server;
  }

  toUser(userId: string, event: string, payload: unknown) {
    this.server?.to(`user:${userId}`).emit(event, payload);
  }

  toAdmins(event: string, payload: unknown) {
    this.server?.to('admins').emit(event, payload);
  }

  /** Closes every socket the user has open, on any instance (via the Redis adapter). */
  disconnectUser(userId: string) {
    this.server?.in(`user:${userId}`).disconnectSockets(true);
  }
}
