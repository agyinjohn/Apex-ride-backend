import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS } from '../common/redis.module';
import { LatLng, haversineM } from '../common/geo';
import { GHANA_PLACES, LocalPlace } from './ghana-places';

/** One autocomplete suggestion. `id` is passed back to `details` to get the coordinates. */
export type Suggestion = { id: string; title: string; subtitle: string; distanceM: number | null; source: 'google' | 'local' };
export type PlaceDetails = { id: string; address: string; lat: number; lng: number };

const GOOGLE = 'https://places.googleapis.com/v1';
const SUGGEST_TTL_S = 24 * 3600;
const DETAILS_TTL_S = 30 * 86400; // Google allows keeping place IDs; coordinates are refreshed monthly
const REVERSE_TTL_S = 7 * 86400;
const NEAR_LOCAL_M = 250; // a pin this close to a known place is named after it

/** Lower-case, no accents or punctuation, single spaces. */
export function normalise(s: string) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Scores a known place against a query: 0 means no match. Every word of the query must start a word
 * of the place's name, area or aliases; a match at the start of the name ranks highest.
 */
export function matchScore(p: LocalPlace, query: string) {
  const q = normalise(query);
  if (!q) return 0;
  const name = normalise(p.name);
  const hay = [name, normalise(p.area), ...(p.aliases ?? []).map(normalise)];
  const words = hay.join(' ').split(' ');
  const terms = q.split(' ');
  if (!terms.every((t) => words.some((w) => w.startsWith(t)))) return 0;
  if (name.startsWith(q)) return 3;
  if (name.includes(q) || (p.aliases ?? []).some((a) => normalise(a).startsWith(q))) return 2;
  return 1;
}

/**
 * Address search for the passenger app. Uses Google Places (New) when GOOGLE_MAPS_API_KEY is set,
 * keeping the key on the server; otherwise, or if Google fails, a built-in list of Ghana places.
 * Results are cached in Redis so repeated searches cost nothing.
 */
@Injectable()
export class PlacesService {
  private readonly log = new Logger(PlacesService.name);

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  private get key() {
    return process.env.GOOGLE_MAPS_API_KEY || null;
  }

  async autocomplete(query: string, near?: LatLng, session?: string): Promise<{ source: 'google' | 'local'; results: Suggestion[] }> {
    const q = query.trim().slice(0, 100);
    if (q.length < 2) return { source: this.key ? 'google' : 'local', results: [] };
    if (this.key) {
      // Rounded to about 1 km so nearby passengers share the cache.
      const cacheKey = `places:ac:${normalise(q)}:${near ? `${near.lat.toFixed(2)},${near.lng.toFixed(2)}` : '-'}`;
      const cached = await this.redis.get(cacheKey);
      if (cached) return { source: 'google', results: JSON.parse(cached) };
      try {
        const results = await this.googleAutocomplete(q, near, session);
        await this.redis.set(cacheKey, JSON.stringify(results), 'EX', SUGGEST_TTL_S);
        if (results.length) return { source: 'google', results };
      } catch (err) {
        this.log.warn(`Places autocomplete failed, using the built-in list: ${(err as Error).message}`);
      }
    }
    return { source: 'local', results: this.localSearch(q, near) };
  }

  localSearch(q: string, near?: LatLng, limit = 8): Suggestion[] {
    return GHANA_PLACES
      .map((p, i) => ({ p, i, score: matchScore(p, q), d: near ? haversineM(near, p) : null }))
      .filter((x) => x.score > 0)
      // Best match first; among equals, the nearest.
      .sort((a, b) => b.score - a.score || (a.d ?? 0) - (b.d ?? 0))
      .slice(0, limit)
      .map(({ p, i, d }) => ({ id: `local:${i}`, title: p.name, subtitle: p.area, distanceM: d == null ? null : Math.round(d), source: 'local' }));
  }

  async details(id: string, session?: string): Promise<PlaceDetails> {
    if (id.startsWith('local:')) {
      const p = GHANA_PLACES[Number(id.slice(6))];
      if (!p) throw new NotFoundException('Place not found');
      return { id, address: `${p.name}, ${p.area}`, lat: p.lat, lng: p.lng };
    }
    if (!id.startsWith('g:') || !/^[A-Za-z0-9_-]{10,300}$/.test(id.slice(2))) throw new NotFoundException('Place not found');
    const cacheKey = `places:d:${id}`;
    const cached = await this.redis.get(cacheKey);
    if (cached) return JSON.parse(cached);
    if (!this.key) throw new NotFoundException('Place not found');
    const params = new URLSearchParams({ languageCode: 'en', regionCode: 'gh', ...(session ? { sessionToken: session } : {}) });
    const res = await fetch(`${GOOGLE}/places/${id.slice(2)}?${params}`, {
      headers: { 'X-Goog-Api-Key': this.key, 'X-Goog-FieldMask': 'id,displayName,formattedAddress,location' },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 404) throw new NotFoundException('Place not found');
    if (!res.ok) throw new Error(`Place details: HTTP ${res.status}`);
    const b: any = await res.json();
    const name: string = b.displayName?.text ?? '';
    const formatted: string = (b.formattedAddress ?? '').replace(/, Ghana$/, '');
    const place = {
      id,
      // "Accra Mall, Spintex Rd, Accra" rather than just the street, so drivers know the landmark.
      address: name && !formatted.startsWith(name) ? `${name}, ${formatted}` : formatted || name,
      lat: b.location.latitude,
      lng: b.location.longitude,
    };
    await this.redis.set(cacheKey, JSON.stringify(place), 'EX', DETAILS_TTL_S);
    return place;
  }

  /** A name for a point dropped on the map. */
  async reverse(at: LatLng): Promise<{ address: string; source: 'google' | 'local' | 'none' }> {
    const nearest = GHANA_PLACES.map((p) => ({ p, d: haversineM(at, p) })).sort((a, b) => a.d - b.d)[0];
    const local = nearest && nearest.d <= NEAR_LOCAL_M ? `Near ${nearest.p.name}, ${nearest.p.area}` : null;
    if (this.key) {
      const cacheKey = `places:rev:${at.lat.toFixed(4)},${at.lng.toFixed(4)}`;
      const cached = await this.redis.get(cacheKey);
      if (cached) return { address: cached, source: 'google' };
      try {
        const params = new URLSearchParams({ latlng: `${at.lat},${at.lng}`, key: this.key, language: 'en', region: 'gh' });
        const res = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${params}`, { signal: AbortSignal.timeout(5000) });
        const b: any = await res.json();
        if (b.status === 'OK' && b.results?.length) {
          // Prefer a street address or named place over a bare plus code.
          const r = b.results.find((x: any) => !x.types?.includes('plus_code')) ?? b.results[0];
          const address = String(r.formatted_address).replace(/, Ghana$/, '');
          await this.redis.set(cacheKey, address, 'EX', REVERSE_TTL_S);
          return { address, source: 'google' };
        }
        if (b.status !== 'ZERO_RESULTS') throw new Error(b.status);
      } catch (err) {
        this.log.warn(`Reverse geocoding failed: ${(err as Error).message}`);
      }
    }
    return local ? { address: local, source: 'local' } : { address: `Pinned location (${at.lat.toFixed(5)}, ${at.lng.toFixed(5)})`, source: 'none' };
  }

  private async googleAutocomplete(q: string, near?: LatLng, session?: string): Promise<Suggestion[]> {
    const body: Record<string, unknown> = {
      input: q,
      includedRegionCodes: ['gh'],
      languageCode: 'en',
      ...(session ? { sessionToken: session } : {}),
      ...(near ? {
        locationBias: { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 30000 } },
        origin: { latitude: near.lat, longitude: near.lng },
      } : {}),
    };
    const res = await fetch(`${GOOGLE}/places:autocomplete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': this.key! },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const b: any = await res.json();
    return (b.suggestions ?? [])
      .map((s: any) => s.placePrediction)
      .filter(Boolean)
      .slice(0, 8)
      .map((p: any) => ({
        id: `g:${p.placeId}`,
        title: p.structuredFormat?.mainText?.text ?? p.text?.text ?? '',
        subtitle: (p.structuredFormat?.secondaryText?.text ?? '').replace(/, Ghana$/, ''),
        distanceM: typeof p.distanceMeters === 'number' ? p.distanceMeters : null,
        source: 'google' as const,
      }));
  }
}
