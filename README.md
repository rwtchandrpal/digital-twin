# TX-01 Transformer Digital Twin

[![CI](https://github.com/rwtchandrpal/digital-twin/actions/workflows/ci.yml/badge.svg)](https://github.com/rwtchandrpal/digital-twin/actions/workflows/ci.yml)

_"A digital shadow of one transformer with model-based inference and a simulated return path."_

## What it is

## Quick start

### How to run (dev)

Requires Node 22. **Node 22 is the tested version** (CI and the Docker image run 22; the author's laptop runs 24, where the suite also passes).

```powershell
npm install
npm run dev
```

The server seeds 30 sim-days of history (≈ 1–2 s), then runs live at ×60 on `http://localhost:3000/api/v1`. Environment: `PORT` (3000), `HOST` (0.0.0.0), `DB_PATH` (`data/twin.db`, recreated at every boot; its directory is created if missing), `SEED` (42) and `DEFAULT_SPEED` (60; one of 1, 60, 600, 3600), `LOG_LEVEL` (info). `SEED` and `DEFAULT_SPEED` override the config and are logged at boot; an invalid value stops the server. If `apps/web/dist` exists it is served at `/`.

Quick checks:

```powershell
curl.exe http://localhost:3000/api/v1/healthz
```

```powershell
curl.exe -N http://localhost:3000/api/v1/stream
```

**Dashboard (dev).** In a second terminal, with the server running:

```powershell
npm run dev:web
```

Open `http://localhost:5173`. Vite proxies `/api` to `http://localhost:3000` (override with the `TWIN_SERVER` environment variable), so the app is same-origin and the SSE stream passes through unbuffered (the server's stream route has no compression). React StrictMode is on in dev, and the SSE client closes its connection in the effect cleanup, so the double mount leaves one stream.

**Dashboard (built).** `npm run build` writes `apps/web/dist`. A server started afterwards serves it at `http://localhost:3000/` with an SPA fallback (restart the server after a rebuild; it checks for `dist` at boot).

SIM timestamps are shown in `Asia/Kolkata` (`assumptions.site.timeZone`), whatever the browser's zone.

### Run with Docker

One image serves the UI, REST and SSE on one origin (multi-stage `node:22-slim`, compiled JS, non-root `node` user):

```powershell
docker compose up --build
```

Then open `http://localhost:3000`. Without Compose:

```powershell
docker build -t tx-01-twin .
```

```powershell
docker run --rm -p 3000:3000 tx-01-twin
```

The container boots in about 4 s (seed ≈ 1.7 s) and stops cleanly on `docker stop` (SIGTERM ends the stream and closes the DB). Pass `-e SEED=7` or `-e DEFAULT_SPEED=3600` to change the run. Deploy checks: `node tools/p8/twin-check.mjs smoke http://localhost:3000` (routes, JSON 404s, SSE headers, 1 Hz ticks, heartbeats).

## Deployed demo and video

**Live:** <https://tx-01-twin.onrender.com/> (Render free, Singapore). It deploys from `main` through `render.yaml` once CI-tested code is pushed.

**Render free limits:**

- **Cold start.** The service sleeps after 15 min with no inbound traffic. The first visit after that shows Render's loading page for about **45 s** (measured 43.8 s); wait for it. That time includes the 30-sim-day re-seed (`seedMs` 15.5–18.5 s on Render), which runs before the port opens. There is no keep-alive or uptime pinger on purpose: the cold start is acceptable, and the demo video covers it.
- **An idle dashboard.** An open dashboard does **not** keep the service awake: Render counts only inbound requests, and the SSE stream (heartbeats included) is outbound. A dashboard left idle for 15+ min is spun down (measured: with only the stream open, Render cut it at exactly 15 min). It then shows RECONNECTING; the next request wakes the service, which re-seeds, and the dashboard recovers through `resync` (§6.5; the recovery path is by design, not browser-tested on Render).
- **Ephemeral disk.** Every boot re-seeds from scratch. The re-seed is deterministic for the same start time, so history looks the same. Operator acks, injected scenarios and control actions are lost on a restart (architecture §3.2).
- **Shared instance.** The public instance is shared: scenarios and acks anyone injects stay until the next restart, deploy or idle spin-down. Because the re-seed is deterministic, every fresh boot starts from the same healthy state.
- **0.1 CPU.** The live loop keeps up: in a `docker run --cpus=0.1 --memory=512m` emulation, 2 min at ×60 had 1 tick overrun and 2 min at ×3600 had none (peak RSS ≈ 145 MB). At ×3600 the UI still updates at 1 Hz, each tick carrying min/max over its 60 substeps.

**Measured on the deployed URL (29 Nov):** `/healthz` 200; no `Content-Encoding` on `/stream` (the server never compresses it and sends `Cache-Control: no-transform`; Cloudflare in front of Render passes it through); a 10-min stream hold (`tools/p8/twin-check.mjs stream`) stayed connected with 600 ticks and 40 heartbeats, 14.9–15.1 s apart; ARCING at ×3600 on a fresh boot raised `DGA.C2H2` 1.0 s after injection, citing IEEE C57.104-2019.

## Architecture overview

## Assumptions

## Late, duplicate and out-of-order data

Every frame carries `(device_id, seq, eventTs)`. Ingest (architecture §7) classifies each one:

| Case                         | Rule                                                              | Effect                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In order**                 | `seq = lastApplied + 1`                                           | Applied to the twin now; raw row + rollup merge.                                                                                                                                  |
| **Out of order**             | `seq > lastApplied + 1`                                           | Held in a per-device reorder buffer, released contiguously as the gap fills. After 2 s wall from the oldest held frame the gap is declared lost (`gaps++`) and the buffer drains. |
| **Buffered (uplink outage)** | Device flag `buffered`                                            | Applied in order and marked `arrival = 'buffered'`; alarms raised from these frames are `retrospective = 1`.                                                                      |
| **Late**                     | `seq ≤ lastApplied`, not stored yet                               | Stored for history only (`arrival = 'late'`, quality bit `UNSCORED`, model columns NULL). Never applied to the model, never raises an alarm.                                      |
| **Duplicate**                | `seq ≤ lastApplied` and already stored, or `seq ≤` seed watermark | Dropped. `INSERT … ON CONFLICT DO NOTHING`; the rollup merges only when `changes === 1`, so a replay never double-counts.                                                         |

Gaps between applied frames are integrated in ⌈gap / maxStep⌉ substeps holding the previous inputs, so a missing hour doesn't become one giant Euler step. Counters are on `GET /api/v1/stats/ingest`.

## API

All under `/api/v1`, JSON, timestamps are sim-time epoch ms.

| Method | Path                                | What                                                                                                                      |
| ------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/healthz`                          | Liveness, sim time, persist status                                                                                        |
| GET    | `/asset`                            | Nameplate and config summary                                                                                              |
| GET    | `/state`                            | Live snapshot: measurements, model, HI, forecast, active alarms                                                           |
| GET    | `/stats/ingest`                     | Ingest counters (accepted, duplicates, reordered, late, buffered, rejected, gaps)                                         |
| GET    | `/telemetry?channel&from&to&bucket` | Time series `[from, to)`; raw before t0−24 h is not kept, so older ranges use ≥ 15-min buckets                            |
| GET    | `/dga?from&to`                      | DGA samples with derived rates / Duval                                                                                    |
| GET    | `/health-index?from&to`             | HI snapshots                                                                                                              |
| GET    | `/alarms?state=active\|all`         | Alarm instances (`active` = state ≠ NORMAL)                                                                               |
| POST   | `/alarms/:id/ack`                   | Acknowledge (404 unknown, 409 not ackable)                                                                                |
| GET    | `/events?from&to`                   | Alarm transitions, scenario and control events                                                                            |
| GET    | `/playback/state?at=ts`             | Reconstructed snapshot at a past sim time                                                                                 |
| POST   | `/sim/clock`                        | Speed / pause                                                                                                             |
| POST   | `/sim/scenarios`                    | Inject a fault scenario (201)                                                                                             |
| DELETE | `/sim/scenarios/:id`                | End a scenario                                                                                                            |
| POST   | `/sim/chaos`                        | Chaos transport rates, outage                                                                                             |
| POST   | `/control/actions`                  | Simulated return path (fans, derate) (201)                                                                                |
| GET    | `/stream`                           | SSE: `snapshot` on connect, then `tick`, `alarm`, `dga`, `health`, `scenario`; replay with `Last-Event-ID`, else `resync` |

## Testing

## Limitations

- Slower faults are detected later and may first be classified in T2.
- For 12 sim-hours after a cold start or a DGA outage, there are no DGA rate alarms: the 24 h OLS slope needs ≥ 12 hourly samples. Level bands and the C₂H₂ check still work.
- Old history is coarse: raw rows are kept only from t0−24 h, so anything older is 4 points per hour (15-min rollups, avg/max; `min`/`max` are `null` where the rollup has no column).
- The PD baseline is learned inside the seed and set at t0−23 d, so the HI for seeded days −30…−23 is restricted ("PD: no data").
- Seeded history is acknowledged by the seed, labelled as such: alarms that returned to normal during the seed are acked with actor `seed`, never `operator`. An alarm still active at t0 stays unacknowledged.
- Seed time is ≈ 1.0–1.1 s warm (1.3–1.9 s cold), above the 200 ms target; the budget is relaxed to 1.5 s (DECISIONS, 28 Nov).

## What production would change
