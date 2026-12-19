import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { EXISTING, start, TRACK } from "./harness.mjs";

let s;
before(async () => { s = await start(); });
after(async () => { await s?.stop(); });

const decode = (str) => {
  const pts = [];
  let [i, lat, lng] = [0, 0, 0];
  const next = () => {
    let [shift, res, b] = [0, 0, 0];
    do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << shift; shift += 5; } while (b >= 32);
    return res & 1 ? ~(res >> 1) : res >> 1;
  };
  while (i < str.length) { lat += next(); lng += next(); pts.push([lat / 1e5, lng / 1e5]); }
  return pts;
};
const metres = ([aLat, aLng], p) => Math.hypot((aLat - p.lat) * 111195, (aLng - p.lng) * 111195 * Math.cos((p.lat * Math.PI) / 180));

test("existing fields are byte-for-byte what v1.3.0 returned", async () => {
  const baseline = JSON.parse(readFileSync(new URL("./baseline-1.3.0.json", import.meta.url)));
  for (const [i, [name, args]] of EXISTING.entries()) {
    const was = JSON.parse(baseline[i]);
    const { data } = await s.call(name, args);
    // New keys are only ever appended, so cutting each record to the old key count gives the old bytes.
    const cut = (n, o) => Object.fromEntries(Object.entries(n).slice(0, Object.keys(o).length));
    const same = Array.isArray(was) ? data.map((n, j) => cut(n, was[j])) : cut(data, was);
    assert.equal(JSON.stringify(same), baseline[i], name);
  }
});

test("all tools are listed and none deletes", async () => {
  const names = (await s.client.listTools()).tools.map((t) => t.name);
  for (const n of ["update_wellness", "get_best_efforts", "get_activity_route", "update_athlete_thresholds", "create_race_event"]) assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => /delete|remove/.test(n)));
});

test("get_wellness adds new and custom fields and omits nulls", async () => {
  const [w] = (await s.call("get_wellness")).data;
  assert.equal(w.respiration, 13.4);
  assert.equal(w.spo2, 97);
  assert.deepEqual(w.custom, { BodyBattery: 81 });
  assert.ok(!("hrv_sdnn" in w));
});

test("activities get zone times only, detail gets the rest", async () => {
  const [ride, run] = (await s.call("get_activities")).data;
  assert.deepEqual(ride.time_in_power_zones_min, [10, 50]);
  assert.deepEqual(run.time_in_pace_zones_min, [10, 40, 2]);
  assert.ok(!("trimp" in ride) && !("device_name" in ride));
  const d = (await s.call("get_activity_detail", { activity_id: "i1" })).data;
  assert.equal(d.kj, 533);
  assert.ok(!("avg_stride_m" in d));
  assert.equal(d.gear_name, "Canyon");
  const rd = (await s.call("get_activity_detail", { activity_id: "i2" })).data;
  assert.equal(rd.avg_vertical_oscillation_cm, 8.9);
  assert.equal(rd.avg_run_cadence, 165);
  assert.ok(!("kj" in rd));
  const swim = (await s.call("get_activity_detail", { activity_id: "i3" })).data;
  assert.ok(!("kj" in swim) && !("avg_vertical_oscillation_cm" in swim), "null must not become 0");
});

test("list_available returns stream names", async () => {
  assert.deepEqual((await s.call("get_activity_streams", { activity_id: "i2", list_available: true })).data, { available: ["time"] });
});

test("get_best_efforts for power and pace", async () => {
  const ride = (await s.call("get_best_efforts", { sport: "Ride", period: "season" })).data;
  assert.deepEqual(ride.efforts[0], { duration_s: 5, watts: 800, date: "2026-12-10", activity_id: "i1" });
  assert.deepEqual(ride.missing, [3600]);
  assert.equal(ride.estimates.eftp_w, 206);
  const run = (await s.call("get_best_efforts", { sport: "Run", period: "all" })).data;
  assert.equal(run.efforts[3].time, "42:00");
  assert.equal(run.efforts[3].pace, "4:12/km");
  assert.equal(run.estimates.critical_pace, "4:04/km");
  assert.ok((await s.call("get_best_efforts", { sport: "Ride", period: "soon" })).isError);
});

test("get_activity_route never exposes the ends", async () => {
  for (const trim of [undefined, 1000]) {
    const { data } = await s.call("get_activity_route", { activity_id: "i1", max_points: 50, ...(trim ? { privacy_trim_m: trim } : {}) });
    const pts = decode(data.polyline);
    const cut = trim ?? 300;
    assert.ok(pts.length <= 50 && pts.length === data.points);
    const hidden = TRACK.filter((p) => p.dist < cut || p.dist > 10000 - cut);
    const closest = Math.min(...pts.flatMap((pt) => hidden.map((p) => metres(pt, p))));
    assert.ok(closest > 2, `${closest} m from a hidden point`);
    assert.ok(data.bbox.min_lat > TRACK[cut / 10 - 1].lat && data.bbox.max_lat < TRACK[1001 - cut / 10].lat);
    assert.ok(data.elevation_profile[0][0] >= cut / 1000);
  }
  const geo = (await s.call("get_activity_route", { activity_id: "i1", format: "geojson" })).data;
  assert.equal(geo.geojson.type, "LineString");
  assert.ok(geo.geojson.coordinates[0][0] < 0, "GeoJSON is [lng, lat]");
  assert.ok((await s.call("get_activity_route", { activity_id: "i1", privacy_trim_m: 0 })).isError);
  assert.equal((await s.call("get_activity_route", { activity_id: "i1", privacy_trim_m: 5000 })).data.result, "too_short");
  const none = await s.call("get_activity_route", { activity_id: "i2" });
  assert.equal(none.data.result, "no_gps");
  assert.ok(!none.isError);
});

test("update_wellness sends only what was passed and appends comments", async () => {
  s.writes.length = 0;
  await s.call("update_wellness", { date: "2027-06-14", injury: 2 });
  assert.deepEqual(s.writes[0], { method: "PUT", path: "/wellness/2027-06-14", body: { injury: 2 } });
  const { data } = await s.call("update_wellness", { date: "2027-06-14", comments: "test note 3/10" });
  assert.match(data.comments, /^Legs ok\n\[\d{4}-\d\d-\d\d \d\d:\d\d\] test note 3\/10$/);
  assert.ok((await s.call("update_wellness", {})).isError);
  assert.ok((await s.call("update_wellness", { mood: 5 })).isError);
  assert.equal(s.writes.length, 2);
});

test("update_athlete_thresholds sends only what was passed", async () => {
  s.writes.length = 0;
  const { data } = await s.call("update_athlete_thresholds", { ftp_w: 210 });
  assert.deepEqual(s.writes[0], { method: "PUT", path: "/sport-settings/Ride?recalcHrZones=false", body: { ftp: 210 } });
  assert.equal(data.before.ftp_w, 200);
  assert.equal(data.after.ftp_w, 210);
  assert.ok(!("also_changed" in data));
  await s.call("update_athlete_thresholds", { sport: "Swim", threshold_pace: "1:40" });
  assert.deepEqual(s.writes[1].body, { threshold_pace: 1 });
  for (const bad of [{}, { lthr: 170 }, { sport: "Run", ftp_w: 250 }, { sport: "Ride", threshold_pace: "4:00" }])
    assert.ok((await s.call("update_athlete_thresholds", bad)).isError, JSON.stringify(bad));
  assert.equal(s.writes.length, 2);
});

test("create_race_event maps priority and target time", async () => {
  s.writes.length = 0;
  const { data } = await s.call("create_race_event", { date: "2027-06-14", name: "Test", priority: "A", sport: "Other", target_time: "2:15:00" });
  assert.deepEqual(s.writes[0].body, { category: "RACE_A", start_date_local: "2027-06-14T00:00:00", type: "Other", name: "Test", moving_time: 8100 });
  assert.equal(data.target_time, "2:15:00");
  assert.ok((await s.call("create_race_event", { date: "2020-01-01", name: "x", priority: "A", sport: "Run" })).isError);
});

test("no unexpected intervals.icu requests were made", () => assert.deepEqual(s.unexpected, []));
