export type LatLng = { lat: number; lng: number };

const EARTH_RADIUS_M = 6_371_000;
const toRad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function isValidLatLng(p: Partial<LatLng> | undefined): p is LatLng {
  return !!p && typeof p.lat === 'number' && typeof p.lng === 'number'
    && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
}

/**
 * Square grid cell id (~1.1 km at Accra's latitude) used for surge zones.
 * Swap for Uber H3 hexagons in production for even cell sizes.
 */
export function zoneId(p: LatLng, cellDeg = 0.01): string {
  return `${Math.floor(p.lat / cellDeg)}:${Math.floor(p.lng / cellDeg)}`;
}

/** Encodes coordinates in Google's polyline format, so apps can draw estimated routes. */
export function encodePolyline(points: LatLng[]): string {
  let out = '';
  let prevLat = 0;
  let prevLng = 0;
  const enc = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (n >= 0x20) {
      s += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    return s + String.fromCharCode(n + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e5);
    const lng = Math.round(p.lng * 1e5);
    out += enc(lat - prevLat) + enc(lng - prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return out;
}
