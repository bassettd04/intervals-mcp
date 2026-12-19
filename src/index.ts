/**
 * intervals.icu MCP server for Claude (Cloudflare Workers)
 *
 * SAFETY BY DESIGN: this file makes exactly five kinds of request to intervals.icu:
 *   - icuGet(): HTTP GET only (reads)
 *   - icuCreateEvent(): one POST to /athlete/{id}/events (creates a new planned workout or race)
 *   - icuUpdateWorkout(): one PUT to /athlete/{id}/events/{eventId} (edits a planned workout)
 *   - icuUpdateWellness(): one PUT to /athlete/{id}/wellness/{date} (only the fields passed)
 *   - icuUpdateSportSettings(): one PUT to /athlete/{id}/sport-settings/{type} (only the fields passed)
 * update_workout only edits WORKOUT events dated from yesterday onwards that are not yet matched
 * to an activity. Completed activities are never written to, and there is no DELETE anywhere.
 * GPS coordinates are only returned trimmed (see route.ts) and are never logged.
 *
 * Secrets (set with `npx wrangler secret put <NAME>`):
 *   INTERVALS_API_KEY  - intervals.icu Settings > Developer Settings
 *   ATHLETE_ID         - e.g. i123456
 *   PATH_SECRET        - long random string; the MCP URL is https://<worker>/<PATH_SECRET>/mcp
 */
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { boundingBox, buildTrack, elevationProfile, encodePolyline, lineString, simplifyTrack, trimTrack } from "./route";

interface Env {
  INTERVALS_API_KEY: string;
  ATHLETE_ID: string;
  PATH_SECRET: string;
  MCP_OBJECT: DurableObjectNamespace;
}

type Json = Record<string, any>;

const BASE = "https://intervals.icu/api/v1";

// ---------- intervals.icu access (GET, create-only POST, narrow PUTs) ----------

function headers(env: Env, extra: Record<string, string> = {}) {
  return {
    Authorization: "Basic " + btoa(`API_KEY:${env.INTERVALS_API_KEY}`),
    Accept: "application/json",
    ...extra,
  };
}

async function icuGet(env: Env, path: string, params: Record<string, string | undefined> = {}): Promise<any> {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), { method: "GET", headers: headers(env) });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function icuSend(env: Env, method: "POST" | "PUT", path: string, body: Json): Promise<any> {
  const res = await fetch(BASE + path, {
    method,
    headers: headers(env, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const icuCreateEvent = (env: Env, body: Json) => icuSend(env, "POST", `/athlete/${env.ATHLETE_ID}/events`, body);

const icuUpdateWorkout = (env: Env, eventId: string, body: Json) =>
  icuSend(env, "PUT", `/athlete/${env.ATHLETE_ID}/events/${encodeURIComponent(eventId)}`, body);

const icuUpdateWellness = (env: Env, date: string, body: Json) =>
  icuSend(env, "PUT", `/athlete/${env.ATHLETE_ID}/wellness/${date}`, body);

const icuUpdateSportSettings = (env: Env, type: string, body: Json) =>
  icuSend(env, "PUT", `/athlete/${env.ATHLETE_ID}/sport-settings/${type}?recalcHrZones=false`, body);

// ---------- helpers ----------

const r = (x: any, dp = 1) =>
  typeof x === "number" && Number.isFinite(x) ? Math.round(x * 10 ** dp) / 10 ** dp : undefined;

function clean(o: Json): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") out[k] = v;
  return out;
}

const isRun = (t?: string) => !!t && /run/i.test(t);
const isSwim = (t?: string) => !!t && /swim/i.test(t);

function mmss(sec: number) {
  let m = Math.floor(sec / 60);
  let s = Math.round(sec - m * 60);
  if (s === 60) { m += 1; s = 0; }
  return `${m}:${String(s).padStart(2, "0")}`;
}

function hms(sec: number) {
  const total = Math.round(sec);
  if (total < 3600) return mmss(total);
  return `${Math.floor(total / 3600)}:${mmss(total % 3600).padStart(5, "0")}`;
}

/** "4:31" or "1:02:30" to seconds. */
const toSeconds = (t: string) => t.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);

function pace(speedMs: any, type?: string) {
  if (typeof speedMs !== "number" || speedMs <= 0) return undefined;
  if (isSwim(type)) return `${mmss(100 / speedMs)}/100m`;
  if (isRun(type)) return `${mmss(1000 / speedMs)}/km`;
  return undefined;
}

function dateOffset(days: number) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Current local time for the athlete, "YYYY-MM-DD HH:MM". */
const londonNow = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/London", dateStyle: "short", timeStyle: "short" }).format(new Date());

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });
const fail = (e: unknown) => ({
  content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true,
});
async function run(fn: () => Promise<unknown>) {
  try { return ok(await fn()); } catch (e) { return fail(e); }
}

function summariseActivity(a: Json): Json {
  const endurance = !isRun(a.type) && !isSwim(a.type);
  return clean({
    id: a.id,
    date: a.start_date_local,
    type: a.type,
    name: a.name,
    duration_min: r((a.moving_time ?? a.elapsed_time) / 60, 0),
    distance_km: r(a.distance / 1000, 2),
    load: r(a.icu_training_load, 0),
    intensity_pct: r(a.icu_intensity, 0),
    avg_hr: r(a.average_heartrate, 0),
    max_hr: r(a.max_heartrate, 0),
    avg_power: r(a.icu_average_watts, 0),
    norm_power: r(a.icu_weighted_avg_watts, 0),
    pace: pace(a.average_speed, a.type),
    avg_speed_kmh: endurance ? r(a.average_speed * 3.6, 1) : undefined,
    cadence: r(a.average_cadence, 0),
    elevation_m: r(a.total_elevation_gain, 0),
    efficiency_factor: r(a.icu_efficiency_factor, 2),
    decoupling_pct: r(a.decoupling, 1),
    rpe: a.icu_rpe ?? a.perceived_exertion,
    feel: a.feel,
  });
}

const zoneMinutes = (secs?: any[]) => (secs?.some((s) => s > 0) ? secs.map((s) => r((s ?? 0) / 60, 1)) : undefined);

function zoneTimes(a: Json): Json {
  return clean({
    time_in_hr_zones_min: zoneMinutes(a.icu_hr_zone_times),
    // intervals.icu appends sweet spot ("SS"), which overlaps the real zones.
    time_in_power_zones_min: zoneMinutes(a.icu_zone_times?.filter((z: Json) => z.id !== "SS").map((z: Json) => z.secs)),
    time_in_pace_zones_min: zoneMinutes(a.pace_zone_times),
  });
}

function activityExtras(a: Json, gearName?: string): Json {
  return clean({
    variability_index: r(a.icu_variability_index, 2),
    trimp: r(a.trimp, 0),
    kj: a.icu_joules ? r(a.icu_joules / 1000, 0) : undefined,
    calories: a.calories,
    carbs_used_g: a.carbs_used,
    avg_temp_c: r(a.average_temp, 1),
    avg_run_cadence: isRun(a.type) && a.average_cadence ? r(a.average_cadence * 2, 0) : undefined,
    // intervals.icu also fills this in for rides, where it means nothing.
    avg_stride_m: isRun(a.type) || isSwim(a.type) ? r(a.average_stride, 2) : undefined,
    avg_ground_contact_ms: r(a.average_stance_time, 0),
    avg_vertical_oscillation_cm: a.average_vertical_oscillation ? r(a.average_vertical_oscillation / 10, 1) : undefined,
    pool_length_m: a.pool_length,
    device_name: a.device_name,
    gear_name: gearName,
  });
}

/** Every standard field of the API's Wellness schema. Anything else in a record is a custom field. */
const WELLNESS_FIELDS = new Set(
  ("id ctl atl rampRate ctlLoad atlLoad sportInfo updated weight restingHR hrv hrvSDNN menstrualPhase " +
    "menstrualPhasePredicted kcalConsumed sleepSecs sleepScore sleepQuality avgSleepingHR soreness fatigue stress " +
    "mood motivation injury spO2 systolic diastolic hydration hydrationVolume readiness baevskySI bloodGlucose " +
    "lactate bodyFat abdomen vo2max comments steps floorsClimbed respiration carbohydrates protein fatTotal " +
    "locked tempWeight tempRestingHR").split(" "),
);

function summariseWellness(w: Json): Json {
  const custom = clean(Object.fromEntries(Object.entries(w).filter(([k]) => !WELLNESS_FIELDS.has(k))));
  return clean({
    date: w.id,
    ctl: r(w.ctl, 1),
    atl: r(w.atl, 1),
    form: typeof w.ctl === "number" && typeof w.atl === "number" ? r(w.ctl - w.atl, 1) : undefined,
    ramp_rate: r(w.rampRate, 1),
    hrv: r(w.hrv, 0),
    hrv_sdnn: r(w.hrvSDNN, 0),
    resting_hr: r(w.restingHR, 0),
    sleep_h: r(w.sleepSecs / 3600, 1),
    sleep_score: r(w.sleepScore, 0),
    sleep_quality: w.sleepQuality,
    avg_sleeping_hr: r(w.avgSleepingHR, 0),
    readiness: r(w.readiness, 0),
    weight_kg: r(w.weight, 1),
    respiration: r(w.respiration, 1),
    spo2: r(w.spO2, 1),
    steps: w.steps,
    vo2max: r(w.vo2max, 1),
    soreness: w.soreness,
    fatigue: w.fatigue,
    stress: w.stress,
    mood: w.mood,
    motivation: w.motivation,
    injury: w.injury,
    comments: w.comments,
    custom: Object.keys(custom).length ? custom : undefined,
  });
}

function summariseThresholds(s: Json, sport: string): Json {
  return clean({
    ftp_w: s.ftp,
    indoor_ftp_w: s.indoor_ftp,
    lthr: s.lthr,
    max_hr: s.max_hr,
    threshold_pace: pace(s.threshold_pace, sport),
  });
}

/** Index of the curve point closest to target, if there is one within 2%. */
function curveIndex(points: number[], target: number) {
  let best = -1;
  points.forEach((p, i) => {
    if (best < 0 || Math.abs(p - target) < Math.abs(points[best] - target)) best = i;
  });
  return best >= 0 && Math.abs(points[best] - target) <= target * 0.02 ? best : -1;
}

// ---------- MCP server ----------

const WELLNESS_SCALES =
  "Scales are 1-4 and a higher number is always worse: soreness, fatigue and stress 1 low, 2 average, 3 high, 4 extreme; " +
  "mood 1 great, 2 good, 3 ok, 4 grumpy; motivation 1 extreme, 2 high, 3 average, 4 low; " +
  "injury 1 none, 2 niggle, 3 poor, 4 injured.";
const SCORE = z.number().int().min(1).max(4).optional();

const POWER_SECS = [5, 60, 300, 1200, 3600];
const PACE_METRES = { Run: [400, 1000, 5000, 10000, 21097.5], Swim: [100, 400, 1500] };

const WORKOUT_SYNTAX = `
Write the workout in intervals.icu workout text. Each step is a line starting with "- ".
Durations: 10m, 30s, 1h. Distances: 1km, 400mtr (use "mtr" for metres, "m" means minutes).
Section headers are plain lines (e.g. "Warmup", "Main Set 4x" repeats the block below 4 times).
Bike targets: % of FTP (e.g. "- 8m 95%" or "- 8m 90-95%"), optional cadence "90rpm".
  Avoid "ramp" steps on bike sessions: MyWhoosh does not handle them reliably.
Run targets: pace ("- 1km 4:10/km Pace"), zones ("- 20m Z2 Pace") or HR ("- 20m 70-75% LTHR").
Swim targets: "- 400mtr 1:55/100m Pace" or "- 4x100mtr" style with rests as separate steps.
Other ("Other Training": elliptical, rowing, cross-training): time-based steps with HR targets
  ("- 20m 70-75% LTHR" or "- 20m Z2 HR"); there is no power or pace. Say the machine in the name.
Strength (WeightTraining, "Weight Training"): list exercises, sets, reps and loads in notes. Steps are optional: if used,
  make each set a timed step with the exercise as text ("- 45s Goblet squat 10 reps") and rests as
  separate timed steps ("- 90s Rest"). Do not add % or pace targets.
Example (bike):
Warmup
- 10m 50-65%
Main Set 4x
- 8m 95%
- 4m 55%
Cooldown
- 10m 50%
Call get_athlete_settings first if you need FTP, LTHR or threshold pace.`;

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "intervals-icu", version: "1.4.0" });

  async init() {
    const env = (this as any).env as Env;
    const A = () => `/athlete/${env.ATHLETE_ID}`;

    this.server.tool(
      "get_activities",
      "List completed activities (summaries: duration, distance, load, HR, power, pace, decoupling, minutes in each HR/power/pace zone). Use activity id with get_activity_detail for intervals.",
      {
        days: z.number().int().min(1).max(365).default(14).describe("Look back this many days (ignored if oldest is set)"),
        oldest: DATE.optional(),
        newest: DATE.optional(),
      },
      async ({ days, oldest, newest }) =>
        run(async () => {
          const list: Json[] = await icuGet(env, `${A()}/activities`, {
            oldest: oldest ?? dateOffset(-days),
            newest: newest ?? dateOffset(0),
          });
          return list
            .map((a) => ({ ...summariseActivity(a), ...zoneTimes(a) }))
            .sort((x, y) => String(x.date).localeCompare(String(y.date)))
            .slice(-150);
        }),
    );

    this.server.tool(
      "get_activity_detail",
      "One activity: full summary plus per-interval/lap data (power, HR, pace, cadence), minutes in each zone, " +
        "TRIMP, kJ, calories, carbs, temperature, running dynamics, pool length, device and gear. " +
        "avg_run_cadence is steps per minute (both feet).",
      { activity_id: z.string().min(1) },
      async ({ activity_id }) =>
        run(async () => {
          const a: Json = await icuGet(env, `/activity/${encodeURIComponent(activity_id)}`, { intervals: "true" });
          const intervals = (a.icu_intervals ?? []).slice(0, 80).map((iv: Json) =>
            clean({
              label: iv.label,
              kind: iv.type,
              start_s: iv.start_time,
              duration_s: iv.moving_time ?? iv.elapsed_time,
              distance_m: r(iv.distance, 0),
              avg_power: r(iv.average_watts, 0),
              norm_power: r(iv.weighted_average_watts, 0),
              avg_hr: r(iv.average_heartrate, 0),
              max_hr: r(iv.max_heartrate, 0),
              pace: pace(iv.average_speed, a.type),
              cadence: r(iv.average_cadence, 0),
              intensity_pct: r(iv.intensity, 0),
            }),
          );
          let gearName: string | undefined = a.gear?.name;
          if (a.gear?.id && !gearName) {
            const gear: Json[] = await icuGet(env, `${A()}/gear`).catch(() => []);
            gearName = gear.find((g) => g.id === a.gear.id)?.name;
          }
          return {
            ...summariseActivity(a),
            description: a.description,
            intervals,
            ...zoneTimes(a),
            ...activityExtras(a, gearName),
          };
        }),
    );

    this.server.tool(
      "get_activity_streams",
      "Time-series for one activity, averaged into buckets (default 30 s) to keep it small. Only use when interval data is not enough. " +
        "Set list_available to see which streams the activity has (running dynamics, temperature, etc.).",
      {
        activity_id: z.string().min(1),
        types: z.array(z.string()).default(["watts", "heartrate", "cadence", "velocity_smooth"])
          .describe("Stream names, e.g. watts, heartrate, cadence, velocity_smooth (m/s), altitude"),
        resolution_s: z.number().int().min(5).max(600).default(30),
        list_available: z.boolean().optional().describe("Only return the names of the streams this activity has"),
      },
      async ({ activity_id, types, resolution_s, list_available }) =>
        run(async () => {
          if (list_available) {
            const a: Json = await icuGet(env, `/activity/${encodeURIComponent(activity_id)}`);
            return { available: a.stream_types ?? [] };
          }
          const raw: Json[] = await icuGet(env, `/activity/${encodeURIComponent(activity_id)}/streams`, {
            types: ["time", ...types].join(","),
          });
          const byType: Record<string, any[]> = Object.fromEntries(raw.map((s) => [s.type, s.data ?? []]));
          const first = types.map((t) => byType[t]).find((d) => d?.length) ?? [];
          const time: number[] = byType.time ?? first.map((_: any, i: number) => i);
          const total = time.length ? time[time.length - 1] : 0;
          const bucket = Math.max(resolution_s, Math.ceil(total / 600));
          const acc = new Map<number, Json>();
          time.forEach((t, i) => {
            const b = Math.floor(t / bucket);
            const row = acc.get(b) ?? { _n: {} as Json, _s: {} as Json };
            for (const ty of types) {
              const v = byType[ty]?.[i];
              if (typeof v === "number") {
                row._s[ty] = (row._s[ty] ?? 0) + v;
                row._n[ty] = (row._n[ty] ?? 0) + 1;
              }
            }
            acc.set(b, row);
          });
          const rows = [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([b, row]) => {
            const out: Json = { t_s: b * bucket };
            for (const ty of types) if (row._n[ty]) out[ty] = r(row._s[ty] / row._n[ty], 1);
            return out;
          });
          return { bucket_s: bucket, missing: types.filter((t) => !byType[t]), rows };
        }),
    );

    this.server.tool(
      "get_wellness",
      "Daily wellness and training load: HRV, resting HR, sleep, readiness, weight, CTL (fitness), ATL (fatigue), form (CTL-ATL), ramp rate, " +
        "respiration, SpO2, steps, VO2max, how the athlete felt, comments, and any custom wellness fields under custom. " +
        WELLNESS_SCALES,
      {
        days: z.number().int().min(1).max(365).default(28),
        oldest: DATE.optional(),
        newest: DATE.optional(),
      },
      async ({ days, oldest, newest }) =>
        run(async () => {
          const list: Json[] = await icuGet(env, `${A()}/wellness`, {
            oldest: oldest ?? dateOffset(-days),
            newest: newest ?? dateOffset(0),
          });
          return list.map(summariseWellness);
        }),
    );

    this.server.tool(
      "get_planned_workouts",
      "Calendar events (planned workouts, races, notes) in a date range. Read-only.",
      {
        days_ahead: z.number().int().min(0).max(180).default(14),
        days_back: z.number().int().min(0).max(90).default(0),
        include_description: z.boolean().default(false).describe("Include the workout text (longer output)"),
      },
      async ({ days_ahead, days_back, include_description }) =>
        run(async () => {
          const list: Json[] = await icuGet(env, `${A()}/events`, {
            oldest: dateOffset(-days_back),
            newest: dateOffset(days_ahead),
          });
          return list.map((e) =>
            clean({
              id: e.id,
              date: String(e.start_date_local ?? "").slice(0, 10),
              category: e.category,
              type: e.type,
              name: e.name,
              duration_min: r(e.moving_time / 60, 0),
              load: r(e.icu_training_load, 0),
              description: include_description ? String(e.description ?? "").slice(0, 1500) : undefined,
            }),
          );
        }),
    );

    this.server.tool(
      "get_athlete_settings",
      "Per-sport thresholds and zones: FTP, indoor FTP, LTHR, max HR, threshold pace, power and HR zones.",
      {},
      async () =>
        run(async () => {
          const list: Json[] = await icuGet(env, `${A()}/sport-settings`);
          return list.map((s) =>
            clean({
              types: s.types,
              ftp: s.ftp,
              indoor_ftp: s.indoor_ftp,
              lthr: s.lthr,
              max_hr: s.max_hr,
              threshold_pace: pace(s.threshold_pace, s.types?.[0]),
              threshold_pace_ms: s.threshold_pace,
              power_zones_pct_ftp: s.power_zones,
              hr_zones_bpm: s.hr_zones,
            }),
          );
        }),
    );

    this.server.tool(
      "create_workout",
      "Create ONE new planned workout on the intervals.icu calendar (use update_workout to change an existing one). " +
        "It syncs to Garmin, and bike workouts sync to MyWhoosh once within 7 days. " +
        "Always show the athlete the workout and get their OK before calling this.\n" + WORKOUT_SYNTAX,
      {
        date: DATE.describe("Day of the workout, YYYY-MM-DD"),
        sport: z.enum(["Ride", "Run", "Swim", "WeightTraining", "Other"])
          .describe("Ride for indoor (MyWhoosh) and outdoor bike, WeightTraining for strength, Other for elliptical and other cardio"),
        name: z.string().min(1).max(80),
        workout: z.string().min(5).max(4000).describe("Workout text in intervals.icu syntax"),
        notes: z.string().max(1000).optional().describe("Optional coaching notes shown above the steps"),
      },
      async ({ date, sport, name, workout, notes }) =>
        run(async () => {
          if (date < dateOffset(-1)) throw new Error("Date is in the past");
          if (date > dateOffset(180)) throw new Error("Date is more than 180 days ahead");
          const description = [notes, workout.trim(), "(created via Claude)"].filter(Boolean).join("\n\n");
          const ev: Json = await icuCreateEvent(env, {
            category: "WORKOUT",
            start_date_local: `${date}T00:00:00`,
            type: sport,
            name,
            description,
          });
          const steps = ev.workout_doc?.steps?.length;
          return clean({
            created: true,
            id: ev.id,
            date,
            sport,
            name,
            duration_min: r(ev.moving_time / 60, 0),
            load: r(ev.icu_training_load, 0),
            parsed_steps: steps,
            warning: steps || sport === "WeightTraining" ? undefined : "intervals.icu parsed no steps: check the workout syntax",
          });
        }),
    );

    this.server.tool(
      "update_workout",
      "Edit ONE existing planned workout (get its id from get_planned_workouts). Only planned workouts dated " +
        "yesterday or later that are not yet matched to a completed activity can be changed; completed " +
        "activities, races and notes cannot. Only the fields you pass are changed. Passing workout replaces " +
        "the whole workout text (and notes). Always show the athlete the change and get their OK before calling this.\n" +
        WORKOUT_SYNTAX,
      {
        event_id: z.string().regex(/^\d+$/, "Use the numeric id from get_planned_workouts"),
        date: DATE.optional().describe("Move the workout to this day, YYYY-MM-DD"),
        name: z.string().min(1).max(80).optional(),
        workout: z.string().min(5).max(4000).optional().describe("New workout text in intervals.icu syntax"),
        notes: z.string().max(1000).optional().describe("Coaching notes shown above the steps (only with workout)"),
      },
      async ({ event_id, date, name, workout, notes }) =>
        run(async () => {
          if (date === undefined && name === undefined && workout === undefined)
            throw new Error("Nothing to change: pass date, name and/or workout");
          if (notes !== undefined && workout === undefined)
            throw new Error("notes can only be changed together with workout");

          const current: Json = await icuGet(env, `${A()}/events/${event_id}`);
          const currentDate = String(current.start_date_local ?? "").slice(0, 10);
          if (current.category !== "WORKOUT") throw new Error(`Event is a ${current.category}, not a planned workout`);
          if (current.paired_activity_id) throw new Error("Workout is already matched to a completed activity");
          if (currentDate < dateOffset(-1)) throw new Error("Workout is in the past");
          if (date !== undefined) {
            if (date < dateOffset(-1)) throw new Error("New date is in the past");
            if (date > dateOffset(180)) throw new Error("New date is more than 180 days ahead");
          }

          const ev: Json = await icuUpdateWorkout(env, event_id, clean({
            start_date_local: date ? `${date}T00:00:00` : undefined,
            name,
            description: workout
              ? [notes, workout.trim(), "(edited via Claude)"].filter(Boolean).join("\n\n")
              : undefined,
          }));
          const steps = ev.workout_doc?.steps?.length;
          return clean({
            updated: true,
            id: ev.id,
            date: String(ev.start_date_local ?? "").slice(0, 10),
            previous_date: date && date !== currentDate ? currentDate : undefined,
            sport: ev.type,
            name: ev.name,
            duration_min: r(ev.moving_time / 60, 0),
            load: r(ev.icu_training_load, 0),
            parsed_steps: steps,
            warning: workout && !steps && ev.type !== "WeightTraining"
              ? "intervals.icu parsed no steps: check the workout syntax"
              : undefined,
          });
        }),
    );

    this.server.tool(
      "update_wellness",
      "Log how the athlete feels on one day: soreness, fatigue, stress, mood, motivation, injury, weight and a comment " +
        "(e.g. \"left Achilles 3/10 after run\"). Only the fields passed are changed. Comments are added to the " +
        "existing ones with a timestamp, never overwritten. Returns the updated day. " + WELLNESS_SCALES,
      {
        date: DATE.optional().describe("YYYY-MM-DD, default today in Europe/London"),
        soreness: SCORE,
        fatigue: SCORE,
        stress: SCORE,
        mood: SCORE,
        motivation: SCORE,
        injury: SCORE,
        comments: z.string().trim().min(1).max(1000).optional().describe("Text to add to the day's comments"),
        weight_kg: z.number().min(30).max(200).optional(),
      },
      async ({ date, comments, weight_kg, ...scores }) =>
        run(async () => {
          const body = clean({ ...scores, weight: weight_kg });
          if (!comments && !Object.keys(body).length) throw new Error("Nothing to change: pass at least one field");
          const now = londonNow();
          const day = date ?? now.slice(0, 10);
          if (comments) {
            const current: Json = await icuGet(env, `${A()}/wellness/${day}`);
            body.comments = [current.comments, `[${now}] ${comments}`].filter(Boolean).join("\n");
          }
          return { updated: true, ...summariseWellness(await icuUpdateWellness(env, day, body)) };
        }),
    );

    this.server.tool(
      "get_best_efforts",
      "Best power (Ride) or pace (Run/Swim) at standard durations or distances over a period, with the date and " +
        "activity id of each best, plus intervals.icu's estimates: eFTP, W', critical power, or critical speed.",
      {
        sport: z.enum(["Ride", "Run", "Swim"]),
        period: z.string().regex(/^([1-9]\d{0,3}d|[1-9]\d?y|season|all)$/, "Use e.g. 42d, 90d, 1y, season or all").default("90d")
          .describe("42d, 90d, 1y, season (current season) or all"),
        durations_s: z.array(z.number().int().positive()).max(30).optional()
          .describe("Ride only, default 5, 60, 300, 1200, 3600"),
        distances_m: z.array(z.number().positive()).max(30).optional()
          .describe("Run/Swim only, default 400, 1000, 5000, 10000, 21097.5 for Run and 100, 400, 1500 for Swim"),
      },
      async ({ sport, period, durations_s, distances_m }) =>
        run(async () => {
          const ride = sport === "Ride";
          if (ride && distances_m) throw new Error("Use durations_s for Ride");
          if (!ride && durations_s) throw new Error(`Use distances_m for ${sport}`);
          const set: Json = await icuGet(env, `${A()}/${ride ? "power" : "pace"}-curves`, {
            type: sport,
            curves: period === "season" ? "s0" : period,
          });
          const curve: Json = set.list?.[0] ?? {};
          const points: number[] = (ride ? curve.secs : curve.distance) ?? [];
          const values: number[] = curve.values ?? curve.watts ?? [];
          const targets = ride ? durations_s ?? POWER_SECS : distances_m ?? PACE_METRES[sport];
          const missing: number[] = [];
          const efforts: Json[] = [];
          for (const target of targets) {
            const i = curveIndex(points, target);
            if (i < 0 || !values[i]) { missing.push(target); continue; }
            const id = curve.activity_id?.[i];
            const source = { date: set.activities?.[id]?.start_date_local?.slice(0, 10), activity_id: id };
            efforts.push(clean(ride
              ? { duration_s: points[i], watts: values[i], ...source }
              : { distance_m: r(points[i], 1), time: hms(values[i]), pace: pace(points[i] / values[i], sport), ...source }));
          }
          let estimates: Json;
          if (ride) {
            const today: Json = await icuGet(env, `${A()}/wellness/${londonNow().slice(0, 10)}`).catch(() => ({}));
            const info: Json = today.sportInfo?.find((s: Json) => s.type === sport) ?? {};
            estimates = clean({
              eftp_w: r(info.eftp, 0),
              w_prime_j: r(info.wPrime, 0),
              p_max_w: r(info.pMax, 0),
              models: curve.powerModels?.map((m: Json) =>
                clean({ model: m.type, critical_power_w: m.criticalPower, w_prime_j: m.wPrime, p_max_w: m.pMax, eftp_w: m.ftp })),
            });
          } else {
            const m: Json = curve.paceModels?.[0] ?? {};
            estimates = clean({
              critical_speed_ms: r(m.criticalSpeed, 3),
              critical_pace: pace(m.criticalSpeed, sport),
              d_prime_m: r(m.dPrime, 0),
              r2: r(m.r2, 3),
            });
          }
          return clean({
            sport,
            period,
            from: curve.start_date_local?.slice(0, 10),
            to: curve.end_date_local?.slice(0, 10),
            efforts,
            missing: missing.length ? missing : undefined,
            estimates: Object.keys(estimates).length ? estimates : undefined,
          });
        }),
    );

    this.server.tool(
      "get_activity_route",
      "GPS route of one activity as an encoded polyline (precision 5) or GeoJSON, with bounding box, elevation gain/loss " +
        "and a [distance_km, altitude_m] elevation profile. The first and last privacy_trim_m metres are always removed, " +
        "so the route does not begin or end at the real start/finish. Returns no_gps for activities without GPS. " +
        "Virtual rides may return the virtual world's coordinates.",
      {
        activity_id: z.string().min(1),
        max_points: z.number().int().min(10).max(2000).default(500),
        format: z.enum(["polyline", "geojson"]).default("polyline"),
        privacy_trim_m: z.number().min(100).max(5000).default(300)
          .describe("Metres hidden at each end of the route, at least 100"),
      },
      async ({ activity_id, max_points, format, privacy_trim_m }) =>
        run(async () => {
          const path = `/activity/${encodeURIComponent(activity_id)}`;
          const a: Json = await icuGet(env, path);
          const base = clean({ activity_id: a.id, type: a.type, distance_km: r(a.distance / 1000, 2) });
          const noGps = { ...base, result: "no_gps", message: "This activity has no GPS track (indoor, pool or virtual)" };
          if (!a.stream_types?.includes("latlng")) return noGps;

          const raw: Json[] = await icuGet(env, `${path}/streams`, { types: "latlng,altitude,distance,time" });
          const stream = (type: string) => raw.find((s) => s.type === type);
          const gps = stream("latlng");
          // data holds latitudes and data2 longitudes.
          const track = buildTrack(gps?.data ?? [], gps?.data2 ?? [], stream("distance")?.data, stream("altitude")?.data);
          if (!track.length) return noGps;

          const trimmed = trimTrack(track, privacy_trim_m);
          if (trimmed.length < 2)
            return { ...base, result: "too_short", message: "Nothing is left of the route after the privacy trim" };
          const route = simplifyTrack(trimmed, max_points);
          const profile = elevationProfile(trimmed, Math.min(max_points, 200));
          return clean({
            ...base,
            elevation_gain_m: r(a.total_elevation_gain, 0),
            elevation_loss_m: r(a.total_elevation_loss, 0),
            privacy_trim_m,
            points: route.length,
            bbox: boundingBox(route),
            ...(format === "geojson" ? { geojson: lineString(route) } : { polyline: encodePolyline(route) }),
            elevation_profile: profile.length ? profile : undefined,
          });
        }),
    );

    this.server.tool(
      "update_athlete_thresholds",
      "Change the athlete's FTP, indoor FTP, LTHR, max HR or threshold pace for one sport. These drive every training " +
        "zone and load figure, so always show the athlete the current and new values and get their explicit " +
        "confirmation before calling this. Only the fields passed are changed. HR zones are not recalculated. " +
        "Returns the values before and after.",
      {
        sport: z.enum(["Ride", "Run", "Swim"]).optional().describe("Required unless only FTP is changed (then Ride)"),
        ftp_w: z.number().int().min(50).max(600).optional().describe("Ride only"),
        indoor_ftp_w: z.number().int().min(50).max(600).optional().describe("Ride only"),
        lthr: z.number().int().min(80).max(230).optional(),
        max_hr: z.number().int().min(100).max(240).optional(),
        threshold_pace: z.string().regex(/^\d{1,2}:[0-5]\d$/, "Use M:SS").optional()
          .describe("M:SS per km for Run, M:SS per 100m for Swim"),
      },
      async ({ sport, ftp_w, indoor_ftp_w, lthr, max_hr, threshold_pace }) =>
        run(async () => {
          const power = ftp_w !== undefined || indoor_ftp_w !== undefined;
          if (!power && lthr === undefined && max_hr === undefined && threshold_pace === undefined)
            throw new Error("Nothing to change: pass at least one threshold");
          if (!sport && (!power || lthr !== undefined || max_hr !== undefined || threshold_pace !== undefined))
            throw new Error("Pass sport: these thresholds are set per sport");
          const type = sport ?? "Ride";
          if (power && type !== "Ride") throw new Error("FTP can only be set for Ride");
          if (threshold_pace && type === "Ride") throw new Error("threshold_pace can only be set for Run or Swim");
          const secs = threshold_pace ? toSeconds(threshold_pace) : undefined;
          if (secs !== undefined && secs < 30) throw new Error("threshold_pace is too fast");

          const body = clean({
            ftp: ftp_w,
            indoor_ftp: indoor_ftp_w,
            lthr,
            max_hr,
            threshold_pace: secs ? (type === "Swim" ? 100 : 1000) / secs : undefined,
          });
          const before: Json = await icuGet(env, `${A()}/sport-settings/${type}`);
          await icuUpdateSportSettings(env, type, body);
          const after: Json = await icuGet(env, `${A()}/sport-settings/${type}`);
          const alsoChanged = Object.keys({ ...before, ...after }).filter(
            (k) => k !== "updated" && !(k in body) && JSON.stringify(before[k]) !== JSON.stringify(after[k]),
          );
          return clean({
            updated: true,
            sport: type,
            before: summariseThresholds(before, type),
            after: summariseThresholds(after, type),
            also_changed: alsoChanged.length ? alsoChanged : undefined,
            note: lthr !== undefined || max_hr !== undefined
              ? "HR zones were not recalculated: check them in intervals.icu settings"
              : undefined,
          });
        }),
    );

    this.server.tool(
      "create_race_event",
      "Create ONE new race on the intervals.icu calendar (cannot edit or delete races). " +
        "Always show the athlete the details and get their OK before calling this.",
      {
        date: DATE.describe("Race day, YYYY-MM-DD"),
        name: z.string().min(1).max(80),
        priority: z.enum(["A", "B", "C"]).describe("A is the main goal race, C the least important"),
        sport: z.enum(["Ride", "Run", "Swim", "Other"]).describe("Use Other for triathlon: intervals.icu has no triathlon type"),
        description: z.string().max(2000).optional(),
        target_time: z.string().regex(/^(\d{1,2}:)?[0-5]?\d:[0-5]\d$/, "Use H:MM:SS or MM:SS").optional()
          .describe("Goal finish time, H:MM:SS or MM:SS. Saved as the event's duration"),
      },
      async ({ date, name, priority, sport, description, target_time }) =>
        run(async () => {
          if (date < londonNow().slice(0, 10)) throw new Error("Date is in the past");
          if (date > dateOffset(730)) throw new Error("Date is more than 2 years ahead");
          const ev: Json = await icuCreateEvent(env, clean({
            category: `RACE_${priority}`,
            start_date_local: `${date}T00:00:00`,
            type: sport,
            name,
            description,
            moving_time: target_time ? toSeconds(target_time) : undefined,
          }));
          return clean({
            created: true,
            id: ev.id,
            date: String(ev.start_date_local ?? "").slice(0, 10),
            category: ev.category,
            type: ev.type,
            name: ev.name,
            duration_min: r(ev.moving_time / 60, 0),
            target_time: ev.moving_time ? hms(ev.moving_time) : undefined,
            description: ev.description,
          });
        }),
    );
  }
}

// ---------- entry point: only /<PATH_SECRET>/mcp is served ----------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    const prefix = `/${env.PATH_SECRET}`;
    const valid =
      typeof env.PATH_SECRET === "string" &&
      env.PATH_SECRET.length >= 32 &&
      (url.pathname === `${prefix}/mcp` || url.pathname.startsWith(`${prefix}/mcp/`));
    if (!valid) return new Response("Not found", { status: 404 });

    url.pathname = url.pathname.slice(prefix.length);
    return MyMCP.serve("/mcp").fetch(new Request(url.toString(), request), env, ctx);
  },
};
