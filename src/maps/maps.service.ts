import { Injectable, Logger } from '@nestjs/common';
import { LatLng, encodePolyline, haversineM } from '../common/geo';

export type Route = { distanceM: number; durationS: number; polyline: string | null; source: 'google' | 'estimate' };

// Accra traffic: average urban speed for estimates when no maps key is configured.
const AVG_SPEED_MPS = 22_000 / 3600;
const ROAD_FACTOR = 1.35; // roads are longer than straight lines

@Injectable()
export class MapsService {
  private readonly log = new Logger(MapsService.name);

  /** Route through all points in order (pickup, stops..., dropoff). */
  async route(points: LatLng[]): Promise<Route> {
    const key = process.env.GOOGLE_MAPS_API_KEY;
    if (key) {
      try {
        return await this.googleRoute(points, key);
      } catch (err) {
        this.log.warn(`Google Directions failed, using estimate: ${(err as Error).message}`);
      }
    }
    return this.estimate(points);
  }

  estimate(points: LatLng[]): Route {
    let straight = 0;
    for (let i = 1; i < points.length; i++) straight += haversineM(points[i - 1], points[i]);
    const distanceM = Math.round(straight * ROAD_FACTOR);
    return { distanceM, durationS: Math.round(distanceM / AVG_SPEED_MPS), polyline: encodePolyline(points), source: 'estimate' };
  }

  /** ETA in seconds for a driver at `from` to reach `to`. Uses the cheap estimate to avoid API cost per driver. */
  etaS(from: LatLng, to: LatLng): number {
    return Math.max(60, Math.round((haversineM(from, to) * ROAD_FACTOR) / AVG_SPEED_MPS));
  }

  private async googleRoute(points: LatLng[], key: string): Promise<Route> {
    const fmt = (p: LatLng) => `${p.lat},${p.lng}`;
    const params = new URLSearchParams({
      origin: fmt(points[0]),
      destination: fmt(points[points.length - 1]),
      key,
      departure_time: 'now',
    });
    if (points.length > 2) params.set('waypoints', points.slice(1, -1).map(fmt).join('|'));
    const res = await fetch(`https://maps.googleapis.com/maps/api/directions/json?${params}`);
    const body: any = await res.json();
    if (body.status !== 'OK') throw new Error(body.status);
    const legs: any[] = body.routes[0].legs;
    return {
      distanceM: legs.reduce((s, l) => s + l.distance.value, 0),
      durationS: legs.reduce((s, l) => s + (l.duration_in_traffic?.value ?? l.duration.value), 0),
      polyline: body.routes[0].overview_polyline.points,
      source: 'google',
    };
  }
}
