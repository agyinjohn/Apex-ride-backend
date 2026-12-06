import { Inject, Injectable, Logger } from '@nestjs/common';
import { createSign } from 'crypto';
import { readFileSync } from 'fs';
import { and, eq, inArray } from 'drizzle-orm';
import { DB, Database } from '../db/db.module';
import { deviceTokens } from '../db/schema';

interface ServiceAccount { project_id: string; client_email: string; private_key: string; token_uri?: string }

export interface PushMessage {
  title: string;
  body: string;
  /** String values only; the apps read `type` and `tripId` to decide where to go. */
  data?: Record<string, string>;
  /** Android notification channel: 'offers' rings loudly, 'trips' is the default. */
  channel?: 'offers' | 'trips' | 'account';
  /** Seconds the message stays useful; an offer is worthless after it times out. */
  ttlSeconds?: number;
}

/**
 * Firebase Cloud Messaging (HTTP v1). Configure with FCM_SERVICE_ACCOUNT (the service
 * account JSON) or FCM_SERVICE_ACCOUNT_FILE (a path to it). Without either, pushes are skipped.
 * Sending never throws: a failed push must not fail the trip action that caused it.
 */
@Injectable()
export class PushService {
  private readonly log = new Logger(PushService.name);
  private account: ServiceAccount | null | undefined;
  private token: { value: string; expiresAt: number } | null = null;
  private tokenRequest: Promise<string> | null = null;

  constructor(@Inject(DB) private readonly db: Database) {}

  get enabled() {
    return !!this.serviceAccount();
  }

  /** Sends to every device the user has registered for the given app. */
  notify(userId: string, app: 'PASSENGER' | 'DRIVER', msg: PushMessage): void {
    if (!this.enabled) return;
    void this.sendToUser(userId, app, msg).catch((err) => this.log.warn(`Push to user failed: ${(err as Error).message}`));
  }

  private async sendToUser(userId: string, app: 'PASSENGER' | 'DRIVER', msg: PushMessage) {
    const rows = await this.db.select({ token: deviceTokens.token }).from(deviceTokens)
      .where(and(eq(deviceTokens.userId, userId), eq(deviceTokens.app, app)));
    const dead: string[] = [];
    await Promise.all(rows.map(async ({ token }) => {
      if ((await this.send(token, msg)) === 'unregistered') dead.push(token);
    }));
    if (dead.length) await this.db.delete(deviceTokens).where(inArray(deviceTokens.token, dead));
  }

  private async send(token: string, msg: PushMessage): Promise<'ok' | 'unregistered' | 'failed'> {
    const sa = this.serviceAccount()!;
    const ttl = msg.ttlSeconds ?? 3600;
    const message = {
      token,
      notification: { title: msg.title, body: msg.body },
      data: msg.data ?? {},
      android: {
        priority: 'HIGH',
        ttl: `${ttl}s`,
        notification: { channel_id: msg.channel ?? 'trips', sound: 'default' },
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl),
        },
        payload: { aps: { sound: 'default' } },
      },
    };
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return 'ok';
    const text = await res.text();
    // A token for an uninstalled app, or one that was never valid, will not work again.
    if (res.status === 404 || text.includes('UNREGISTERED') || (res.status === 400 && text.includes('registration token'))) {
      return 'unregistered';
    }
    if (res.status === 401) this.token = null;
    this.log.warn(`FCM send failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    return 'failed';
  }

  /** OAuth access token from a self-signed service-account JWT, cached until shortly before it expires. */
  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    // Parallel sends share one token request.
    this.tokenRequest ??= this.fetchAccessToken().finally(() => (this.tokenRequest = null));
    return this.tokenRequest;
  }

  private async fetchAccessToken(): Promise<string> {
    const sa = this.serviceAccount()!;
    const tokenUri = sa.token_uri ?? 'https://oauth2.googleapis.com/token';
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
    const res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Google token exchange failed: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return this.token.value;
  }

  private serviceAccount(): ServiceAccount | null {
    if (this.account !== undefined) return this.account;
    try {
      const raw = process.env.FCM_SERVICE_ACCOUNT
        ?? (process.env.FCM_SERVICE_ACCOUNT_FILE ? readFileSync(process.env.FCM_SERVICE_ACCOUNT_FILE, 'utf8') : '');
      const parsed = raw ? (JSON.parse(raw) as ServiceAccount) : null;
      this.account = parsed?.project_id && parsed.client_email && parsed.private_key ? parsed : null;
      if (raw && !this.account) this.log.error('FCM service account is missing project_id, client_email or private_key');
    } catch (err) {
      this.log.error(`Could not read the FCM service account: ${(err as Error).message}`);
      this.account = null;
    }
    return this.account;
  }
}
