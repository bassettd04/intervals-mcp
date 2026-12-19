/** Runs the real Worker bundle in wrangler dev against a fake intervals.icu. No real account is touched. */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const SECRET = "test-secret-0123456789-0123456789-0123";

export const ACTIVITIES = [
  {
    id: "i1", start_date_local: "2026-12-10T10:00:00", type: "Ride", name: "Road ride", moving_time: 3600, elapsed_time: 3700,
    distance: 30123.4, icu_training_load: 50, icu_intensity: 70.2, average_heartrate: 130, max_heartrate: 150,
    icu_average_watts: 180, icu_weighted_avg_watts: 190, average_speed: 8.36, average_cadence: 74.4,
    total_elevation_gain: 210.4, total_elevation_loss: 200.2, icu_efficiency_factor: 1.4615, decoupling: 3.14, icu_rpe: 4, feel: 2,
    icu_hr_zone_times: [1800, 1500, 300, 0, 0, 0, 0],
    icu_zone_times: [{ id: "Z1", secs: 600 }, { id: "Z2", secs: 3000 }, { id: "SS", secs: 120 }],
    icu_variability_index: 1.0135, trimp: 55.4, icu_joules: 532800, calories: 560, carbs_used: 70, average_temp: 11.26, average_stride: 2.88,
    device_name: "Edge", gear: { id: "b1" }, stream_types: ["time", "watts", "latlng", "distance", "altitude"],
    description: "Nice", icu_intervals: [{ label: "L1", type: "WORK", start_time: 0, moving_time: 600, distance: 5000, average_watts: 200 }],
  },
  {
    id: "i2", start_date_local: "2026-12-11T10:00:00", type: "Run", name: "Run", moving_time: 3120, distance: 10020, average_speed: 3.21,
    average_cadence: 82.3, average_heartrate: 140, pace_zone_times: [600, 2400, 120], average_stride: 1.171,
    average_stance_time: 241.6, average_vertical_oscillation: 89.4, stream_types: ["time"],
  },
  { id: "i3", start_date_local: "2026-12-12T08:00:00", type: "Swim", name: "Pool", moving_time: 1800, distance: 1500, average_speed: 0.95, pool_length: 25,
    icu_joules: null, average_vertical_oscillation: null, average_cadence: null },
];
const WELLNESS = {
  id: "2026-12-16", ctl: 40.04, atl: 50.06, rampRate: 1.23, weight: 80.2, restingHR: 50, hrv: 60.4, hrvSDNN: null, sleepSecs: 27000,
  sleepScore: 80, sleepQuality: 1, avgSleepingHR: 52.2, readiness: null, soreness: 2, comments: "Legs ok", respiration: 13.44,
  spO2: 97, steps: 9000, vo2max: 50, locked: null, sportInfo: [{ type: "Ride", eftp: 205.6, wPrime: 18000.4, pMax: 900 }], BodyBattery: 81, Empty: null,
};
const SETTINGS = { id: 7, types: ["Ride"], ftp: 200, indoor_ftp: 190, lthr: 170, max_hr: 190, power_zones: [55, 75], hr_zones: [130, 150], updated: "a" };
const EVENT = { id: 5, start_date_local: "2026-12-20T00:00:00", category: "RACE_B", type: "Run", name: "10k", moving_time: 2400, icu_training_load: 60 };

/** 10 km track heading north-east, one point per 10 m. */
export const TRACK = Array.from({ length: 1001 }, (_, i) => ({
  lat: 10 + i * 0.00006, lng: -30 + i * 0.0001 + Math.sin(i / 30) * 0.001, dist: i * 10, alt: 20 + Math.sin(i / 80) * 15,
}));
const STREAMS = {
  time: TRACK.map((_, i) => i * 3), distance: TRACK.map((p) => p.dist), altitude: TRACK.map((p) => p.alt),
  watts: TRACK.map((_, i) => 150 + (i % 20)), latlng: TRACK.map((p) => p.lat),
};

export async function start(src = "src/index.ts") {
  const out = mkdtempSync(join(tmpdir(), "icu-"));
  execFileSync("npx", ["wrangler", "deploy", src, "--dry-run", "--outdir", out], { stdio: "pipe" });
  const writes = [];
  const unexpected = [];
  const state = { wellness: { ...WELLNESS }, settings: { ...SETTINGS } };
  const handle = async (req) => {
    const url = new URL(req.url);
    const path = url.pathname.replace("/api/v1", "").replace("/athlete/i0", "");
    const json = (d) => Response.json(d);
    if (req.method !== "GET") {
      const body = await req.json();
      writes.push({ method: req.method, path: path + url.search, body });
      if (req.method === "POST" && path === "/events") return json({ id: 99, ...body });
      if (path.startsWith("/wellness/")) return json(Object.assign(state.wellness, body));
      if (path.startsWith("/sport-settings/")) return json(Object.assign(state.settings, body, { updated: "b" }));
    }
    if (path === "/activities") return json(ACTIVITIES);
    const act = path.match(/^\/activity\/(\w+)(\/streams)?$/);
    if (act?.[2]) return json(url.searchParams.get("types").split(",").filter((t) => STREAMS[t]).map((type) =>
      ({ type, data: STREAMS[type], ...(type === "latlng" ? { data2: TRACK.map((p) => p.lng) } : {}) })));
    if (act) return json(ACTIVITIES.find((a) => a.id === act[1]));
    if (path === "/gear") return json([{ id: "b1", name: "Canyon" }]);
    if (path === "/wellness") return json([state.wellness]);
    if (path.startsWith("/wellness/")) return json(state.wellness);
    if (path === "/events") return json([EVENT]);
    if (path === "/sport-settings") return json([SETTINGS]);
    if (path.startsWith("/sport-settings/")) return json(state.settings);
    const activities = { i1: ACTIVITIES[0], i2: ACTIVITIES[1] };
    if (path === "/power-curves") return json({ activities, list: [{ id: url.searchParams.get("curves"), start_date_local: "2026-09-20T00:00:00",
      end_date_local: "2026-12-19T00:00:00", secs: [1, 5, 60, 300, 1200], values: [900, 800, 400, 290, 250], activity_id: ["i1", "i1", "i1", "i1", "i1"],
      powerModels: [{ type: "FFT_CURVES", criticalPower: 200, wPrime: 18000, pMax: 900, ftp: 205 }] }] });
    if (path === "/pace-curves") return json({ activities, list: [{ distance: [400, 1000, 5000, 10000], values: [80, 220, 1200, 2520],
      activity_id: ["i2", "i2", "i2", "i2"], paceModels: [{ type: "CS", criticalSpeed: 4.1, dPrime: 180, r2: 0.998 }] }] });
    unexpected.push(`${req.method} ${path}`);
    return new Response("not mocked", { status: 404 });
  };
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const reply = await handle(new Request(`http://mock${req.url}`, {
      method: req.method, body: chunks.length ? Buffer.concat(chunks) : undefined,
    }));
    res.writeHead(reply.status, { "Content-Type": "application/json" }).end(await reply.text());
  });
  await new Promise((done) => mock.listen(0, "127.0.0.1", done));

  // The only change to the bundle: intervals.icu's address becomes the fake server's.
  const bundle = join(out, basename(src, ".ts") + ".js");
  const code = readFileSync(bundle, "utf8");
  const real = "https://intervals.icu/api/v1";
  if (!code.includes(real)) throw new Error("intervals.icu address not found in the bundle");
  writeFileSync(bundle, code.replaceAll(real, `http://127.0.0.1:${mock.address().port}/api/v1`));

  const port = 20000 + Math.floor(Math.random() * 20000);
  const dev = spawn("npx", ["wrangler", "dev", bundle, "--config", "wrangler.jsonc", "--no-bundle", "--port", String(port), "--persist-to", mkdtempSync(join(tmpdir(), "icu-state-")),
    "--var", "INTERVALS_API_KEY:k", "--var", "ATHLETE_ID:i0", "--var", `PATH_SECRET:${SECRET}`], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  await new Promise((done, failed) => {
    const timer = setTimeout(() => failed(new Error(`wrangler dev did not start:\n${log}`)), 30000);
    const read = (d) => { log += d; if (log.includes("Ready on")) { clearTimeout(timer); done(); } };
    dev.stdout.on("data", read);
    dev.stderr.on("data", read);
  }).catch((e) => { process.kill(-dev.pid); mock.close(); throw e; });
  const url = new URL(`http://127.0.0.1:${port}/${SECRET}/mcp`);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url));
  return {
    client, url: url.href, writes, unexpected,
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = res.content[0].text;
      return { text, isError: !!res.isError, data: res.isError || !/^[[{]/.test(text) ? undefined : JSON.parse(text) };
    },
    async stop() { await client.close(); process.kill(-dev.pid); mock.closeAllConnections(); mock.close(); },
  };
}

/** Calls whose existing fields must never change. */
export const EXISTING = [
  ["get_activities", {}], ["get_activity_detail", { activity_id: "i1" }], ["get_activity_detail", { activity_id: "i2" }],
  ["get_activity_streams", { activity_id: "i1" }], ["get_activity_streams", { activity_id: "i1", types: ["altitude"], resolution_s: 60 }],
  ["get_wellness", {}], ["get_planned_workouts", {}], ["get_athlete_settings", {}],
];
