/**
 * intervals.icu MCP server for Claude (Cloudflare Workers)
 *
 * SAFETY BY DESIGN: this file makes exactly three kinds of request to intervals.icu:
 *   - icuGet(): HTTP GET only (reads)
 *   - icuCreateWorkout(): one POST to /athlete/{id}/events (creates a new planned workout)
 *   - icuUpdateWorkout(): one PUT to /athlete/{id}/events/{eventId} (edits a planned workout)
 * update_workout only edits WORKOUT events dated from yesterday onwards that are not yet matched
 * to an activity. Completed activities are never written to, and there is no DELETE anywhere.
 *
 * Secrets (set with `npx wrangler secret put <NAME>`):
 *   INTERVALS_API_KEY  - intervals.icu Settings > Developer Settings
 *   ATHLETE_ID         - e.g. i123456
 *   PATH_SECRET        - long random string; the MCP URL is https://<worker>/<PATH_SECRET>/mcp
 */
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface Env {
  INTERVALS_API_KEY: string;
  ATHLETE_ID: string;
  PATH_SECRET: string;
  MCP_OBJECT: DurableObjectNamespace;
}

type Json = Record<string, any>;

const BASE = "https://intervals.icu/api/v1";

// ---------- intervals.icu access (GET + create-only POST) ----------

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

async function icuCreateWorkout(env: Env, body: Json): Promise<any> {
  const res = await fetch(`${BASE}/athlete/${env.ATHLETE_ID}/events`, {
    method: "POST",
    headers: headers(env, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function icuUpdateWorkout(env: Env, eventId: string, body: Json): Promise<any> {
  const res = await fetch(`${BASE}/athlete/${env.ATHLETE_ID}/events/${encodeURIComponent(eventId)}`, {
    method: "PUT",
    headers: headers(env, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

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

// ---------- MCP server ----------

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
  server = new McpServer({ name: "intervals-icu", version: "1.0.0" });

  async init() {
    const env = (this as any).env as Env;
    const A = () => `/athlete/${env.ATHLETE_ID}`;

    this.server.tool(
      "get_activities",
      "List completed activities (summaries: duration, distance, load, HR, power, pace, decoupling). Use activity id with get_activity_detail for intervals.",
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
            .map(summariseActivity)
            .sort((x, y) => String(x.date).localeCompare(String(y.date)))
            .slice(-150);
        }),
    );

    this.server.tool(
      "get_activity_detail",
      "One activity: full summary plus per-interval/lap data (power, HR, pace, cadence).",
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
          return { ...summariseActivity(a), description: a.description, intervals };
        }),
    );

    this.server.tool(
      "get_activity_streams",
      "Time-series for one activity, averaged into buckets (default 30 s) to keep it small. Only use when interval data is not enough.",
      {
        activity_id: z.string().min(1),
        types: z.array(z.string()).default(["watts", "heartrate", "cadence", "velocity_smooth"])
          .describe("Stream names, e.g. watts, heartrate, cadence, velocity_smooth (m/s), altitude"),
        resolution_s: z.number().int().min(5).max(600).default(30),
      },
      async ({ activity_id, types, resolution_s }) =>
        run(async () => {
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
      "Daily wellness and training load: HRV, resting HR, sleep, readiness, weight, CTL (fitness), ATL (fatigue), form (CTL-ATL), ramp rate.",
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
          return list.map((w) =>
            clean({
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
            }),
          );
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
          const ev: Json = await icuCreateWorkout(env, {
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
