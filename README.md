# intervals.icu MCP server

A personal remote MCP server on Cloudflare Workers that lets Claude read training data from
[intervals.icu](https://intervals.icu), plan workouts and races, and log wellness.

It never deletes anything and never writes to completed activities.

## Conventions

- Output is compact JSON. Units are in the field names (`duration_min`, `distance_km`).
- Empty fields are left out, so a missing field means there is no data.
- Dates are `YYYY-MM-DD`.

## Read tools

| Tool | Inputs (default) | Output |
|------|------------------|--------|
| `get_activities` | `days` (14), or `oldest` / `newest` | One row per activity: `id`, `date`, `type`, `name`, `duration_min`, `distance_km`, `load`, `intensity_pct`, `avg_hr`, `max_hr`, `avg_power`, `norm_power`, `avg_speed_kmh`, `pace`, `cadence`, `elevation_m`, `efficiency_factor`, `decoupling_pct`, `rpe`, `feel`, and `time_in_hr_zones_min`, `time_in_power_zones_min`, `time_in_pace_zones_min` (one number per zone, zone 1 first) |
| `get_activity_detail` | `activity_id` | The row above, `description` and `intervals`, plus `variability_index`, `trimp`, `kj`, `calories`, `carbs_used_g`, `avg_temp_c`, `avg_run_cadence` (steps per minute, both feet), `avg_stride_m`, `avg_ground_contact_ms`, `avg_vertical_oscillation_cm`, `pool_length_m`, `device_name`, `gear_name` |
| `get_activity_streams` | `activity_id`, `types` (watts, heartrate, cadence, velocity_smooth), `resolution_s` (30), `list_available` | `bucket_s`, `missing`, `rows`. With `list_available: true`, only `available`: the stream names the activity has |
| `get_activity_route` | `activity_id`, `max_points` (500, max 2000), `format` (`polyline` or `geojson`), `privacy_trim_m` (300, min 100) | `distance_km`, `elevation_gain_m`, `elevation_loss_m`, `points`, `bbox`, `polyline` or `geojson`, `elevation_profile` as `[distance_km, altitude_m]` pairs. `result: "no_gps"` when there is no track |
| `get_best_efforts` | `sport` (Ride, Run, Swim), `period` (`90d`; also `42d`, `1y`, `season`, `all`), `durations_s` for Ride, `distances_m` for Run and Swim | `efforts` with `date` and `activity_id`, `missing`, and `estimates`: eFTP, W′ and critical power, or critical speed and pace |
| `get_wellness` | `days` (28), or `oldest` / `newest` | One row per day: `date`, `ctl`, `atl`, `form`, `ramp_rate`, `hrv`, `hrv_sdnn`, `resting_hr`, `avg_sleeping_hr`, `sleep_h`, `sleep_score`, `sleep_quality`, `readiness`, `weight_kg`, `respiration`, `spo2`, `steps`, `vo2max`, the scores below, `comments`, and `custom` for custom wellness fields |
| `get_planned_workouts` | `days_ahead` (14), `days_back` (0), `include_description` | Planned workouts, races and notes: `id`, `date`, `category`, `type`, `name`, `duration_min`, `load` |
| `get_athlete_settings` | none | Thresholds and zones per sport |

## Write tools

Each changes only what is passed and returns the result.

| Tool | Inputs | Notes |
|------|--------|-------|
| `create_workout` | `date`, `sport` (Ride, Run, Swim, WeightTraining, Other), `name`, `workout`, `notes` | Up to 180 days ahead |
| `update_workout` | `event_id`, then any of `date`, `name`, `workout`, `notes` | Planned workouts only, not yet completed |
| `create_race_event` | `date`, `name`, `priority` (A, B, C), `sport` (Ride, Run, Swim, Other), `description`, `target_time` | Use Other for triathlon. The target time is saved as the event's duration |
| `update_wellness` | `date` (today, Europe/London), any of the scores below, `comments`, `weight_kg` | Comments are added with a timestamp, never overwritten |
| `update_athlete_thresholds` | `sport`, any of `ftp_w`, `indoor_ftp_w`, `lthr`, `max_hr`, `threshold_pace` | Returns `before` and `after`. Claude must confirm the values first. HR zones are not recalculated |

### Wellness scores

intervals.icu scores run from 1 to 4, and a higher number is always worse.

| Field | 1 | 2 | 3 | 4 |
|-------|---|---|---|---|
| `soreness`, `fatigue`, `stress` | low | average | high | extreme |
| `mood` | great | good | ok | grumpy |
| `motivation` | extreme | high | average | low |
| `injury` | none | niggle | poor | injured |

## Route privacy

`get_activity_route` removes the first and last `privacy_trim_m` metres before anything else, and coordinates are never
logged. The trim is measured along the track, so a route that passes home part-way through still shows that section.

## Setup

```bash
npm install
npx wrangler login
npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put ATHLETE_ID
npx wrangler secret put PATH_SECRET
npm run deploy
```

`PATH_SECRET` is a random string of at least 32 characters. The connector URL is
`https://<worker>.<account>.workers.dev/<PATH_SECRET>/mcp`. Anyone with that URL can use the server, so keep it private
and never commit it.

After adding or changing tools, remove and re-add the connector in Claude and start a new chat, because the tool list is cached.

## Tests

| Command | What it does |
|---------|--------------|
| `npm test` | Runs the real Worker locally against a fake intervals.icu. Also checks that the fields version 1.3.0 returned are unchanged |
| `npm run test:live` | Calls the read tools on the live server and prints a sample of each. Asks for the connector URL |
| `npm run test:live -- --write` | Also calls the write tools. Leaves a test race and wellness entry 150 days ahead to delete by hand, and saves the current Run LTHR back unchanged |
| `npm run type-check` | TypeScript |
| `scripts/check-tools.sh` | Lists the live tools |
