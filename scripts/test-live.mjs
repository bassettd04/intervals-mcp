/**
 * Calls every new or changed tool on the live server and prints a trimmed sample of each.
 * Usage: node scripts/test-live.mjs            read tools only
 *        node scripts/test-live.mjs --write    also the write tools, see writeTests()
 * Asks for your full connector URL (hidden). Route output is summarised, never printed.
 */
import { stdin, stdout } from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function askHidden(prompt) {
  stdout.write(prompt);
  stdin.setRawMode?.(true);
  stdin.setEncoding("utf8");
  return new Promise((done) => {
    let value = "";
    const read = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") process.exit(1);
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode?.(false);
          stdin.off("data", read).pause();
          stdout.write("\n");
          return done(value.trim());
        }
        value = ch === "\u007f" ? value.slice(0, -1) : value + ch;
      }
    };
    stdin.on("data", read).resume();
  });
}

const client = new Client({ name: "test-live", version: "1" });
let failures = 0;

async function call(name, args = {}, show = (d) => d) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  const data = res.isError ? undefined : JSON.parse(text);
  if (res.isError) failures++;
  console.log(`\n${res.isError ? "FAILED" : "ok"}  ${name} ${JSON.stringify(args)}`);
  console.log(`    ${(res.isError ? text : JSON.stringify(show(data))).slice(0, 700)}`);
  return data;
}

async function readTests() {
  await call("get_wellness", { days: 2 });
  const activities = (await call("get_activities", { days: 30 }, (d) => d.slice(-2))) ?? [];
  for (const type of ["Ride", "Run", "Swim"]) {
    const a = activities.findLast((x) => x.type === type);
    if (!a) { console.log(`\nskip  no ${type} in the last 30 days`); continue; }
    await call("get_activity_detail", { activity_id: a.id }, (d) => ({ ...d, intervals: `${d.intervals.length} intervals` }));
    await call("get_activity_streams", { activity_id: a.id, list_available: true });
    await call("get_activity_route", { activity_id: a.id }, (d) =>
      d.result ? d : { points: d.points, polyline_chars: d.polyline.length, profile_points: d.elevation_profile?.length,
        distance_km: d.distance_km, elevation_gain_m: d.elevation_gain_m, privacy_trim_m: d.privacy_trim_m });
  }
  for (const sport of ["Ride", "Run", "Swim"]) await call("get_best_efforts", { sport, period: "90d" });
  await call("get_planned_workouts", { days_ahead: 30 }, (d) => d.slice(0, 2));
}

/** Leaves one wellness entry and one race about five months ahead: delete both by hand in intervals.icu. */
async function writeTests() {
  const date = new Date(Date.now() + 150 * 864e5).toISOString().slice(0, 10);
  await call("update_wellness", { date, injury: 2, comments: "API test, please delete" });
  await call("update_wellness", { date, comments: "second comment, the first must still be there" });
  await call("create_race_event", { date, name: "API TEST - delete me", priority: "C", sport: "Run", target_time: "45:00" });
  // Writes the current LTHR back, so nothing changes.
  const run = (await call("get_athlete_settings")).find((s) => s.types.includes("Run"));
  if (run?.lthr) await call("update_athlete_thresholds", { sport: "Run", lthr: run.lthr });
  console.log(`\nNow delete the test race and wellness entry on ${date} in intervals.icu.`);
}

await client.connect(new StreamableHTTPClientTransport(new URL(await askHidden("Paste your full connector URL: "))));
await readTests();
if (process.argv.includes("--write")) await writeTests();
await client.close();
console.log(failures ? `\n${failures} call(s) failed` : "\nAll calls succeeded");
process.exit(failures ? 1 : 0);
