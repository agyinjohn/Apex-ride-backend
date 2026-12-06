// Demo driver simulator: brings the seeded drivers online around Accra, accepts offers,
// drives to pickup, starts and completes trips. Lets you demo the passenger app alone.
// Requires the API to run with DEMO_MODE=true (not for production).
// Usage: npm run simulate
import 'dotenv/config';
import { io, Socket } from 'socket.io-client';
import { DEMO_DRIVERS } from '../src/db/seed';

const API = process.env.API_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const TICK_MS = 3000;
const SPEED_MPS = 12; // ~43 km/h

type Pt = { lat: number; lng: number };

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

function step(from: Pt, to: Pt, metres: number): { p: Pt; arrived: boolean; heading: number } {
  const dLat = (to.lat - from.lat) * 111_320;
  const dLng = (to.lng - from.lng) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const dist = Math.hypot(dLat, dLng);
  const heading = ((Math.atan2(dLng, dLat) * 180) / Math.PI + 360) % 360;
  if (dist <= metres) return { p: to, arrived: true, heading };
  const f = metres / dist;
  return { p: { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f }, arrived: false, heading };
}

class SimDriver {
  private token = '';
  private socket!: Socket;
  private pos: Pt;
  private target: Pt | null = null;
  private trip: { id: string; phase: 'to_pickup' | 'waiting' | 'to_dropoff'; dropoff: Pt } | null = null;
  private wander: Pt;

  constructor(private readonly d: (typeof DEMO_DRIVERS)[number]) {
    this.pos = { lat: d.lat, lng: d.lng };
    this.wander = this.randomNear(this.pos);
  }

  private log(msg: string) {
    console.log(`[${this.d.name.padEnd(13)}] ${msg}`);
  }

  private randomNear(p: Pt): Pt {
    return { lat: p.lat + (Math.random() - 0.5) * 0.02, lng: p.lng + (Math.random() - 0.5) * 0.02 };
  }

  async start() {
    const req = await call('POST', '/auth/otp/request', undefined, { phone: this.d.phone });
    const { token } = await call('POST', '/auth/otp/verify', undefined, { phone: this.d.phone, code: req.devCode, app: 'driver' });
    this.token = token;
    this.socket = io(API, { auth: { token }, transports: ['websocket'] });
    await new Promise<void>((r) => this.socket.on('connect', () => r()));
    await call('POST', '/drivers/me/online', token, this.pos);
    this.log(`online (${this.d.category})`);

    this.socket.on('trip:offer', (o) => this.onOffer(o));
    this.socket.on('trip:updated', (t) => {
      if (this.trip?.id === t.id && t.status === 'CANCELLED') {
        this.log('passenger cancelled');
        this.trip = null;
      }
    });
    setInterval(() => this.tick().catch((e) => this.log(`error: ${e.message}`)), TICK_MS);
  }

  private async onOffer(o: any) {
    this.log(`offer GH₵${o.fare / 100} to ${o.dropoff.address}`);
    await new Promise((r) => setTimeout(r, 2000 + Math.random() * 2000));
    try {
      await call('POST', `/trips/${o.tripId}/accept`, this.token);
      this.trip = { id: o.tripId, phase: 'to_pickup', dropoff: o.dropoff };
      this.target = o.pickup;
      this.log('accepted, driving to pickup');
    } catch (e) {
      this.log(`accept failed: ${(e as Error).message}`);
    }
  }

  private async tick() {
    let heading = 0;
    if (this.trip && this.target) {
      const s = step(this.pos, this.target, (SPEED_MPS * TICK_MS) / 1000);
      this.pos = s.p;
      heading = s.heading;
      if (s.arrived) await this.onReached();
    } else {
      const s = step(this.pos, this.wander, 4);
      this.pos = s.p;
      heading = s.heading;
      if (s.arrived) this.wander = this.randomNear({ lat: this.d.lat, lng: this.d.lng });
    }
    this.socket.emit('driver:location', { ...this.pos, heading });
  }

  private async onReached() {
    if (!this.trip) return;
    if (this.trip.phase === 'to_pickup') {
      this.target = null;
      this.trip.phase = 'waiting';
      await call('POST', `/trips/${this.trip.id}/arrive`, this.token);
      this.log('arrived at pickup');
      setTimeout(async () => {
        if (!this.trip) return;
        await call('POST', `/trips/${this.trip.id}/start`, this.token, { pin: 'DEMO' });
        this.trip.phase = 'to_dropoff';
        this.target = this.trip.dropoff;
        this.log('trip started');
      }, 6000);
    } else if (this.trip.phase === 'to_dropoff') {
      const t = await call('POST', `/trips/${this.trip.id}/complete`, this.token, { pin: 'DEMO' });
      this.log(`completed, fare GH₵${t.fare / 100}`);
      this.trip = null;
      this.target = null;
    }
  }
}

async function main() {
  for (const d of DEMO_DRIVERS) await new SimDriver(d).start();
  console.log(`${DEMO_DRIVERS.length} demo drivers running. Ctrl+C to stop.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
