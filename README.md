# TX-01 Transformer Digital Twin

_"A digital shadow of one transformer with model-based inference and a simulated return path."_

## What it is

## Quick start

### How to run (dev)

Requires Node 22 (tested on 22 and 24).

```powershell
npm install
npm run dev
```

The server seeds 30 sim-days of history (≈ 1–2 s), then runs live at ×60 on `http://localhost:3000/api/v1`. Environment: `PORT` (3000), `HOST` (0.0.0.0), `DB_PATH` (`data/twin.db`, recreated at every boot), `LOG_LEVEL` (info). If `apps/web/dist` exists it is served at `/`.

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

### Docker

_Placeholder until P8._

## Deployed demo and video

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
