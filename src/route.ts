/**
 * GPS route helpers for get_activity_route. Pure functions, no I/O and no logging:
 * coordinates must never be written to the Worker logs or put in error messages.
 */

export interface TrackPoint {
  lat: number;
  lng: number;
  /** Metres from the start of the activity. */
  dist: number;
  /** Metres, missing when the device recorded no altitude. */
  alt?: number;
}

const EARTH_M = 6371008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

function haversine(aLat: number, aLng: number, bLat: number, bLng: number) {
  const h =
    Math.sin(rad(bLat - aLat) / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Joins the streams into points, dropping samples without a GPS fix. Distance falls back to GPS distance. */
export function buildTrack(lats: any[], lngs: any[], dists?: any[], alts?: any[]): TrackPoint[] {
  const out: TrackPoint[] = [];
  const useStream = !!dists?.some((d) => num(d) && d > 0);
  for (let i = 0; i < lats.length; i++) {
    const lat = lats[i];
    const lng = lngs[i];
    if (!num(lat) || !num(lng) || (lat === 0 && lng === 0)) continue;
    const prev = out[out.length - 1];
    const streamDist = useStream ? dists![i] : undefined;
    const dist = num(streamDist)
      ? streamDist
      : prev ? prev.dist + haversine(prev.lat, prev.lng, lat, lng) : 0;
    out.push({ lat, lng, dist, alt: num(alts?.[i]) ? alts![i] : undefined });
  }
  return out;
}

/** Drops every point within trimM metres (along the track) of the first or last GPS fix. */
export function trimTrack(track: TrackPoint[], trimM: number): TrackPoint[] {
  if (track.length < 2) return [];
  const from = track[0].dist + trimM;
  const to = track[track.length - 1].dist - trimM;
  return track.filter((p) => p.dist >= from && p.dist <= to);
}

/**
 * Douglas-Peucker with a point budget: keeps the endpoints, then repeatedly splits the segment
 * with the largest deviation until maxPoints are kept or nothing deviates any more.
 */
function douglasPeucker(n: number, maxPoints: number, deviation: (i: number, a: number, b: number) => number): number[] {
  if (n <= 2) return Array.from({ length: n }, (_, i) => i);
  type Split = { a: number; b: number; at: number; dev: number };
  const heap: Split[] = [];
  const push = (a: number, b: number) => {
    let at = -1;
    let dev = 0;
    for (let i = a + 1; i < b; i++) {
      const d = deviation(i, a, b);
      if (d > dev) { dev = d; at = i; }
    }
    if (at < 0) return;
    heap.push({ a, b, at, dev });
    for (let i = heap.length - 1; i > 0; ) {
      const parent = (i - 1) >> 1;
      if (heap[parent].dev >= heap[i].dev) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  };
  const pop = (): Split => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ; ) {
        let big = i;
        for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && heap[c].dev > heap[big].dev) big = c;
        if (big === i) break;
        [heap[big], heap[i]] = [heap[i], heap[big]];
        i = big;
      }
    }
    return top;
  };
  const kept = [0, n - 1];
  push(0, n - 1);
  while (heap.length && kept.length < maxPoints) {
    const s = pop();
    kept.push(s.at);
    push(s.a, s.at);
    push(s.at, s.b);
  }
  return kept.sort((x, y) => x - y);
}

export function simplifyTrack(track: TrackPoint[], maxPoints: number): TrackPoint[] {
  if (track.length < 3) return track;
  // Local flat projection in metres, accurate enough for choosing which points matter.
  const k = Math.cos(rad(track[0].lat));
  const x = track.map((p) => rad(p.lng - track[0].lng) * k * EARTH_M);
  const y = track.map((p) => rad(p.lat - track[0].lat) * EARTH_M);
  return douglasPeucker(track.length, maxPoints, (i, a, b) => {
    const dx = x[b] - x[a];
    const dy = y[b] - y[a];
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((x[i] - x[a]) * dx + (y[i] - y[a]) * dy) / len2)) : 0;
    return Math.hypot(x[i] - x[a] - t * dx, y[i] - y[a] - t * dy);
  }).map((i) => track[i]);
}

/** Elevation profile as [distance_km, altitude_m] pairs. */
export function elevationProfile(track: TrackPoint[], maxPoints: number): [number, number][] {
  const pts = track.filter((p) => p.alt !== undefined) as (TrackPoint & { alt: number })[];
  return douglasPeucker(pts.length, maxPoints, (i, a, b) => {
    const span = pts[b].dist - pts[a].dist;
    const t = span > 0 ? (pts[i].dist - pts[a].dist) / span : 0;
    return Math.abs(pts[i].alt - (pts[a].alt + t * (pts[b].alt - pts[a].alt)));
  }).map((i) => [Math.round(pts[i].dist / 10) / 100, Math.round(pts[i].alt * 10) / 10]);
}

/** Google encoded polyline, precision 5. */
export function encodePolyline(track: TrackPoint[]): string {
  let out = "";
  let pLat = 0;
  let pLng = 0;
  const put = (delta: number) => {
    let v = delta < 0 ? ~(delta << 1) : delta << 1;
    while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    out += String.fromCharCode(v + 63);
  };
  for (const p of track) {
    const lat = Math.round(p.lat * 1e5);
    const lng = Math.round(p.lng * 1e5);
    put(lat - pLat);
    put(lng - pLng);
    pLat = lat;
    pLng = lng;
  }
  return out;
}

const round5 = (x: number) => Math.round(x * 1e5) / 1e5;

export function lineString(track: TrackPoint[]) {
  return { type: "LineString", coordinates: track.map((p) => [round5(p.lng), round5(p.lat)]) };
}

export function boundingBox(track: TrackPoint[]) {
  let [minLat, minLng, maxLat, maxLng] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of track) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLng = Math.min(minLng, p.lng);
    maxLng = Math.max(maxLng, p.lng);
  }
  return { min_lat: round5(minLat), min_lng: round5(minLng), max_lat: round5(maxLat), max_lng: round5(maxLng) };
}
