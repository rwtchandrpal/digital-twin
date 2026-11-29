# TX-01 Transformer Digital Twin

[![CI](https://github.com/rwtchandrpal/digital-twin/actions/workflows/ci.yml/badge.svg)](https://github.com/rwtchandrpal/digital-twin/actions/workflows/ci.yml)

**Live:** <https://tx-01-twin.onrender.com/> · **Demo video (3–4 min):** <VIDEO_LINK>

_"A digital shadow of one transformer with model-based inference and a simulated return path."_

- One 132/33 kV, 60/100 MVA ONAN/ONAF transformer, simulated with its own physics, streamed through a deliberately unreliable transport into a twin that estimates what no sensor measures: the IEC 60076-7 hot spot, paper ageing, the Duval fault class and an explained health index.
- Alarms follow ISA-18.2 (delays, deadbands, ack). The screen follows ISA-101 (grey when normal, colour only for abnormal states).
- 30 sim-days of history are seeded at boot. You can scrub back through them and inject faults.

> **Cold start.** The Render free service sleeps after 15 min without inbound requests. The first visit after that takes **about 45 s** (measured 43.8 s), including a fresh 30-day re-seed. An open dashboard does **not** keep it awake: the SSE stream is outbound. An idle dashboard shows **RECONNECTING**; the next request wakes the service, which re-seeds, and the page recovers through `resync`.

**Documents:** [Research note](RESEARCH_NOTE.md) · [AI note](AI_NOTE.md) · [Architecture](docs/architecture.md) (every formula, number and contract) · [Decisions log](docs/DECISIONS.md) · [Implementation plan](docs/implementation_plan.md) · [Demo runbook](docs/demo_runbook.md) · [Brief](docs/brief.md)

## What it is

Data flows automatically from the (simulated) asset to the model. That is the **shadow** level.

- **Inference:** the twin computes what sensors can't see.
- **Return path:** fans forced on or derate to X pu, sent back to the _simulated_ plant. In production this would be a recommendation to an operator or SCADA, never a blind write.

It is not a full digital twin: there is no real asset, and the control loop is closed only against the simulator.

| Maturity level  | Reached?   | Feature                                                                   |
| --------------- | ---------- | ------------------------------------------------------------------------- |
| 1. Descriptive  | Yes        | Live values, trends, history                                              |
| 2. Diagnostic   | Yes (core) | Virtual hot spot, ageing, Duval class, health index with reason codes     |
| 3. Predictive   | Partly     | Time-to-limit forecast at current load. Remaining-life estimate           |
| 4. Prescriptive | Simulated  | Derate recommendation + fans-on / derate actions applied to the simulator |

**Stated fidelity:**

- Physics step ≤ 60 s of simulated time.
- IEC 60076-7 differential thermal model, two-stage cooling.
- Rule-based DGA / PD / HI analytics.

**Out of scope (documented, not built):** IEC 61850/Modbus gateway, MQTT, auth/multi-user, fleet view, bushings, OLTC, moisture, PRPD patterns, 3D, ML.

Every parameter and threshold carries a confidence tag:

- **[V]** read in a cited source
- **[C]** widely reproduced from a paywalled standard, not checked against the original; configurable and tagged `Check` in the UI
- **[D]** design choice

All of them live in [`config/tx-01.json`](config/tx-01.json) with their tag.

## Quick start

### Run (dev)

Requires Node 22 and npm. **Node 22 is the tested version** (CI and the Docker image run 22; the author's laptop runs 24, where the suite also passes). The Docker route needs Docker with Compose v2. A fresh-clone run of this README (install, dev, test, typecheck, lint, build, Docker build/run + smoke) passed on 29 Nov on Node 24; `docker compose up` itself was not re-run then.

```powershell
npm install
```

```powershell
npm run dev
```

The server seeds 30 sim-days of history (best warm 0.87 s on Windows, 1.12 s on Linux; up to about 1.6 s cold), then runs live at ×60 on `http://localhost:3000/api/v1`. `npm run dev` starts the API only. For the dashboard, either:

- **Dev UI:** in a second terminal, `npm run dev:web`, then open `http://localhost:5173`. Vite proxies `/api` to `http://localhost:3000` (override with `TWIN_SERVER`), so the SSE stream is same-origin and unbuffered. React StrictMode is on in dev; the SSE client closes its connection in the effect cleanup, so the double mount leaves one stream.
- **Built UI:** run `npm run build`, then (re)start `npm run dev`. The server serves `apps/web/dist` at `http://localhost:3000/` with an SPA fallback. It checks for `dist` at boot.

Quick checks:

```powershell
curl.exe http://localhost:3000/api/v1/healthz
```

```powershell
curl.exe -N http://localhost:3000/api/v1/stream
```

SIM timestamps are shown in `Asia/Kolkata` (`assumptions.site.timeZone`), whatever the browser's zone.

### Environment

| Variable        | Default        | Meaning                                                                                 |
| --------------- | -------------- | --------------------------------------------------------------------------------------- |
| `PORT`          | 3000           | HTTP port (Render sets its own)                                                         |
| `HOST`          | 0.0.0.0        | Bind address                                                                            |
| `DB_PATH`       | `data/twin.db` | SQLite file, **deleted and rebuilt at every boot**. Its directory is created if missing |
| `SEED`          | 42             | Master PRNG seed (decimal, 0 … 2³² − 1). Same seed + same t0 → byte-identical run       |
| `DEFAULT_SPEED` | 60             | Start speed, one of 1, 60, 600, 3600                                                    |
| `LOG_LEVEL`     | info           | pino level                                                                              |

`SEED` and `DEFAULT_SPEED` override the config and are logged at boot. An invalid value stops the server.

### Run with Docker

One image serves the UI, REST and SSE on one origin (multi-stage `node:22-slim`, compiled JS, non-root `node` user):

```powershell
docker compose up --build
```

Then open `http://localhost:3000`. The container answers `/healthz` in about 4 s and stops cleanly on `docker stop`. Without Compose:

```powershell
docker build -t tx-01-twin .
```

```powershell
docker run --rm -p 3000:3000 tx-01-twin
```

Pass `-e SEED=7` or `-e DEFAULT_SPEED=3600` to change the run. Deploy smoke check (routes, JSON 404s, SSE headers, 1 Hz ticks, heartbeats):

```powershell
node tools/p8/twin-check.mjs smoke http://localhost:3000
```

### Tests

```powershell
npm test
```

```powershell
npm run typecheck
```

```powershell
npm run lint
```

```powershell
npm run test:perf
```

`npm test` runs 680 tests (domain 360, server 196, web 124). `test:perf` is wall-time only and is kept out of CI: seed budget and 30-day plant run. See [Testing](#testing).

## Deployed demo

**Live:** <https://tx-01-twin.onrender.com/> (Render free, Singapore). It deploys from `main` through [`render.yaml`](render.yaml).

- **Cold start:** about 45 s after 15 min idle (measured 43.8 s). That includes the re-seed (`seedMs` 15.5–18.5 s on Render), which runs before the port opens.
  - No keep-alive and no uptime pinger, on purpose.
- **An idle dashboard is spun down.** Render counts only inbound requests, and the SSE stream is outbound.
  - Measured: with only the stream open, Render cut it at exactly 15 min.
  - The page then shows RECONNECTING and recovers through `resync` on the next request. This path is by design and has not been tried in a browser on Render.
  - Render's changelog says free services now stay active while _receiving_ WebSocket messages. SSE heartbeats go the other way.
- **Ephemeral disk.** Every boot re-seeds from scratch, deterministically for the same start time. Acks, injected scenarios and control actions are lost on a restart.
- **Shared instance.** Scenarios and acks anyone injects stay until the next restart.
- **0.1 CPU.** In a `--cpus=0.1 --memory=512m` emulation:
  - 2 min at ×60 had 1 tick overrun; 2 min at ×3600 had none.
  - Peak RSS ≈ 145 MB.

**Measured on the deployed URL (29 Nov):**

- No `Content-Encoding` on `/stream`.
- A 10-min stream hold stayed connected: 600 ticks, 40 heartbeats 14.9–15.1 s apart.
- ARCING at ×3600 on a fresh boot raised `DGA.C2H2` 1.0 s after injection, citing IEEE C57.104-2019.

## Architecture

```mermaid
flowchart LR
  subgraph SIM["Simulator (physical side, in-process)"]
    CLK["SimClock<br/>1 Hz wall tick, ×1…×3600"]
    PLANT["Plant model<br/>'true' thermal + gas + PD<br/>(params differ from twin)"]
    SCN["Scenario engine<br/>faults = physics changes"]
    EDGE["Edge device 'edge-1'<br/>+ DGA monitor 'dga-1'<br/>seq numbers, buffering"]
    CHAOS["Chaos transport<br/>dup / reorder / late / outage"]
    CLK --> PLANT --> EDGE --> CHAOS
    SCN --> PLANT
  end

  subgraph ING["Ingestion & validation"]
    VAL["zod schema +<br/>plausibility bounds"]
    RB["Per-device reorder buffer<br/>contiguous release, 2 s gap timeout"]
    CLS["Classifier<br/>in-order / buffered / late / duplicate"]
    VAL --> RB --> CLS
  end

  subgraph CORE["Twin core (pure domain, no I/O)"]
    DQ["Data-quality rules<br/>stuck / range / spike / stale"]
    TH["IEC 60076-7 thermal model<br/>(virtual hot spot) + residual"]
    AG["Ageing V, loss of life,<br/>RUL, forecast, derate"]
    DGA["DGA status + rates +<br/>gated Duval T1 + CO2/CO"]
    PDX["PD baseline & ratio"]
    ALM["Alarm engine<br/>ISA-18.2 state machine"]
    HI["Health index<br/>weighted + cap + reasons"]
    DQ --> TH --> AG --> ALM
    DGA --> ALM
    PDX --> ALM
    AG --> HI
    DGA --> HI
    PDX --> HI
    DQ --> HI
  end

  subgraph STORE["Storage (SQLite, WAL)"]
    DB[("telemetry · telemetry_15m<br/>dga_samples · health_snapshots<br/>alarms · alarm_events<br/>scenario_events · control_actions")]
  end

  subgraph API["Express 5"]
    REST["REST /api/v1/*"]
    SSE["SSE /api/v1/stream<br/>ring buffer, Last-Event-ID"]
    STATIC["Static React build"]
  end

  UI["React dashboard<br/>ISA-101-style HMI<br/>Live + Playback"]

  CHAOS -- "IngestAdapter.receive()" --> VAL
  CLS -- "applied frames" --> DQ
  CLS -- "all accepted frames<br/>(idempotent upsert)" --> DB
  CORE -- "derived values, alarms, HI" --> DB
  CORE -- "events" --> SSE
  DB --> REST
  REST --> UI
  SSE --> UI
  UI -- "ack, scenarios, clock, chaos, actions" --> REST
  REST -- "ControlAdapter (return path)" --> PLANT
```

- **One Node process** runs everything: a 1 Hz wall tick advances sim time by `speed` seconds in substeps of ≤ 60 s. ×60 is the default; ×3600 shows a multi-day gas fault in minutes.
- **The plant is the "true" transformer.** It has a fan controller, gas generation and loss, a PD process and sensor noise. Its thermal parameters differ slightly from the twin's (τo +10 %, Δθ +1 K), so the measured-vs-model residual is a real signal, not zero by construction.
- **Faults change physics or the sensor layer, never a displayed value.** The twin has to infer them.
- **The twin core never reads plant state.** It sees only frames that came through `IngestAdapter`, after validation, reordering and classification. It is a pure TypeScript package (`@twin/domain`) with no I/O and no wall clock, shared with the web app for types and Duval geometry.
- **Per frame:** data quality → thermal model + residual → ageing → alarm engine.
- **Per DGA sample:** status + 24 h rates → gate → incremental Duval → alarms.
- **Every 15 sim-min:** an HI snapshot + the forecast.
- **Storage:** SQLite (WAL), one transaction per tick, idempotent writes.
- **Push:** SSE, with a 600-event replay ring and `Last-Event-ID`. REST carries commands and history.
- **UI:** React + ECharts. One view selector feeds every panel from either live or reconstructed (playback) state, never mixed.

Full design: [docs/architecture.md](docs/architecture.md).

## Late, duplicate and out-of-order data

Every frame carries `(device_id, seq, eventTs)`. Three principles (architecture §7):

1. Order by per-device `seq` and place by event time, never by arrival time.
2. Make every write idempotent (at-least-once delivery + an idempotent sink = effectively once).
3. Keep **history truth** apart from **live state**. History accepts any valid frame in any order. The model (an ODE integrated forward) and the alarm engine only see a monotonic stream per device.

| Case                         | Rule                                                    | Effect                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In order**                 | `seq = lastApplied + 1`                                 | Applied to the twin at once (zero added latency); raw row + rollup merge                                                                                                                                 |
| **Out of order**             | `seq > lastApplied + 1`                                 | Held in a per-device reorder buffer, **released contiguously** as the gap fills (`reordered`). After 2 s wall from the oldest held frame the gap is declared lost (`gaps`) and the buffer drains         |
| **Buffered (uplink outage)** | Device flag `buffered`                                  | Applied in order, stored `arrival = 'buffered'`. Alarms raised from these frames are `retrospective` and shown "backfilled"                                                                              |
| **Late**                     | `seq ≤ lastApplied`, not stored yet                     | **History only:** `arrival = 'late'`, quality bit `UNSCORED`, model columns NULL. Never applied to the model, never raises an alarm (the engine ignores any sample at or before a rule's last timestamp) |
| **Duplicate**                | already stored, already held, or `seq ≤` seed watermark | Dropped: `INSERT … ON CONFLICT DO NOTHING`; the rollup merges only when `changes === 1`, so a replay never double-counts (`duplicates`)                                                                  |

- **Gaps:** gaps between applied frames are integrated in ⌈gap / maxStep⌉ substeps holding the previous inputs, so a missing hour doesn't become one giant Euler step.
- **Staleness:** the stale threshold is max(3 × period, 4 s × speed). That's 240 s at ×60 and 4 h at ×3600, so a 20-min outage goes stale only at ×60 or slower. Speeding up time stretches network tolerances too.
- **Counters:** `GET /api/v1/stats/ingest` and the simulator drawer.
- **At scale (§7.3):** the same semantics over MQTT/Kafka partitioned by device, `UNIQUE (device_id, seq)` in TimescaleDB, and continuous aggregates whose refresh window is wider than the expected lateness.

## Assumptions

| #   | Assumption                                                                                                                                      | Tag                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| A1  | 132/33 kV, **60 MVA ONAN / 100 MVA ONAF**, YNd11, free-breathing conservator, non-thermally-upgraded Kraft paper                                | [D]                 |
| A2  | "pu" load is referenced to the **100 MVA ONAF** rating. LV current is derived from nominal 33 kV (1,750 A at 100 MVA). Voltage is not simulated | [D]                 |
| A3  | Site: Pantnagar, late November. Ambient = 17 °C mean ± 7 °C daily swing, peak at 15:00                                                          | [D], low confidence |
| A4  | In service 15 years. Insulation life consumed at boot: **28 %** of 180,000 h                                                                    | [D] / [C]           |
| A5  | Online DGA monitor samples every **1 simulated hour**. Edge monitor (temperatures, load, fan command, PD summary) samples every physics substep | [D]                 |
| A6  | One transformer, one operator, no authentication. Acks are attributed to `"operator"`                                                           | [D]                 |

Other values worth knowing:

- **Health-index weights** (DGA 10, thermal 8, PD 8, life 6, load 4) are [D], illustrative and not utility-calibrated.
- **HI bands** are [C], low confidence: Very Poor ≤ 30, Poor ≤ 50, Fair ≤ 70, Good ≤ 85, Very Good > 85.
- **Gas level bands** are [V] (arXiv 2504.15310), used as proxies for the paywalled IEEE C57.104-2019 tables [C].
- **Rate limits** are [D].
- **DGA analyser noise** is σ = 1.5 % of the value, with a 0.05 ppm floor for C₂H₂. That is a ±2σ reading of "±3 %, 0.1 ppm" [D].

## Design decisions and trade-offs

The full table (D1–D16) is in [architecture §11](docs/architecture.md#11-design-decisions-and-trade-offs). The reasons are in [DECISIONS.md](docs/DECISIONS.md).

| Decision     | Chosen                                                             | Rejected                         | Why                                                                                                                      |
| ------------ | ------------------------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Asset        | Oil-immersed power transformer                                     | Switchgear, generator            | Open, citable physics (IEC 60076-7, Duval, HI methods)                                                                   |
| Model        | Physics (IEC) + rules                                              | ML                               | ML trained on my own synthetic data proves nothing. Revisit with fleet data                                              |
| Live push    | **SSE** + REST commands                                            | WebSocket, polling               | One-way push; `Last-Event-ID` replay for free. **The decision I changed my mind on**: the research default was WebSocket |
| History      | 15-min rollups (avg/min/max) + 1-min last 24 h + 1-s last hour     | Uniform 1-min for 30 d           | Max preserved (a 6-min spike survives). Seed budget 1.5 s (first target 200 ms, relaxed with measurements)               |
| Late data    | seq + idempotent upsert + contiguous reorder + late → history only | Rewinding the model on late data | Correct history, zero normal-path latency, a model that never rewinds and alarms that don't flap                         |
| Duval        | Gated + incremental                                                | Always-on cumulative             | The triangle has no normal zone: healthy background gas reads T2                                                         |
| HI vs alarms | Separate engines; HI with worst-case cap at 30                     | HI-driven alarms; plain average  | A weighted average can hide a critical failure mode (CIGRE TB 761)                                                       |
| Time         | Accelerated sim clock                                              | Wall clock only                  | DGA faults take days; stale thresholds scale with speed                                                                  |
| Deployment   | One container on Render free + video                               | Split web/API hosts              | One origin, no CORS. The cold start is accepted                                                                          |

## API

All under `/api/v1`, JSON, timestamps are sim-time epoch ms.

| Method | Path                                    | What                                                                                                                                                            |
| ------ | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/healthz`                              | Liveness, sim time, `seedMs`, uptime, persist status, tick overruns                                                                                             |
| GET    | `/asset`                                | Nameplate, config, rule catalogue, standard refs, `sources` (confidence tags), `t0`                                                                             |
| GET    | `/state`                                | Live snapshot: measurements, model, HI, forecast, active alarms (same shape as the SSE `snapshot`)                                                              |
| GET    | `/stats/ingest`                         | Ingest counters (accepted, duplicates, reordered, late, buffered, rejected, gaps)                                                                               |
| GET    | `/telemetry?from&to&channels&maxPoints` | Time series `[from, to)`, bucket picked so that points ≤ `maxPoints` (default 1,500). Raw before t0−24 h is not kept, so older ranges use ≥ 15-min buckets      |
| GET    | `/dga?from&to`                          | DGA samples with rates, gate, Duval cumulative / incremental                                                                                                    |
| GET    | `/health-index?from&to`                 | HI snapshots                                                                                                                                                    |
| GET    | `/alarms?state=active\|all`             | Alarm instances with explanations (`active` = state ≠ NORMAL)                                                                                                   |
| POST   | `/alarms/:id/ack`                       | Acknowledge (404 unknown, 409 already acked or closed; a 409 changes nothing)                                                                                   |
| GET    | `/events?from&to`                       | Alarm transitions, scenario and control events (playback markers)                                                                                               |
| GET    | `/playback/state?at=ts`                 | Reconstructed snapshot at a past sim time                                                                                                                       |
| POST   | `/sim/clock`                            | Speed / pause                                                                                                                                                   |
| POST   | `/sim/scenarios`                        | Inject a fault scenario (201; 409 if the same type is active)                                                                                                   |
| DELETE | `/sim/scenarios/:id`                    | End a scenario                                                                                                                                                  |
| GET    | `/sim/chaos`                            | Current chaos settings and outage                                                                                                                               |
| POST   | `/sim/chaos`                            | Chaos transport rates, outage                                                                                                                                   |
| POST   | `/control/actions`                      | Simulated return path: `FANS_FORCE_ON`, `DERATE`, `CLEAR` (201)                                                                                                 |
| GET    | `/stream`                               | SSE: `snapshot` on connect, then `tick` (1 Hz), `alarm`, `dga`, `health`, `scenario`, `action`, `clock`; replay with `Last-Event-ID` / `?since=`, else `resync` |

Errors: `{ error: { code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT', message } }`. Unknown `/api/...` paths return a JSON 404.

## Testing

Expected values come from the architecture's recomputed tables, not from the implementation. They were written before the code, and mutation checks confirm that changing a constant breaks a test. `npm test` = 680 tests. CI runs lint, typecheck, test and build, plus a Docker job that builds, boots, smoke-tests and stops the image.

Headline tests:

| Area         | Test (file › describe)                                                                | Asserts                                                                                                                                                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Thermal      | `packages/domain/test/thermal.test.ts` › steady state, step, fan failure              | §4.1 table: steady θh 88.2 / 108.0 / 142.0 °C at K 0.8 / 1.0 / 1.3; step crossings 5 / 12 / 22 min; fan-failure residual 7.1 / 19.7 / 40.6 K @ 15 / 60 / 240 min (±0.3)                                                                                                           |
| Step size    | `thermal.test.ts` › step-size invariance                                              | 1 h at dt = 1 s vs 60 s within 0.3 K (documented cases); property test over the envelope within 0.5 K                                                                                                                                                                             |
| Duval        | `duval.test.ts` › property: rule classifier == point-in-polygon                       | Random compositions: exactly one zone polygon holds the point, and it is the rule's zone; one point per zone; healthy gas reads T2 but the gate stays shut                                                                                                                        |
| Health index | `hi.test.ts` › monotonicity; cap                                                      | Worsening any single input never raises HI (fast-check); DGA score 0 → HI 30.0 Very Poor (raw 72.2); boot inputs → 95.8                                                                                                                                                           |
| HI display   | `apps/web/test/format.test.ts` › HI number shown and band agree                       | 85.4 Very Good vs 85.0 Good; 30.4 Poor vs 30.0 Very Poor                                                                                                                                                                                                                          |
| Alarms       | `alarms.test.ts` › chatter, spike, lifecycle, escalation                              | ±1 K around 120 °C for 2 h → 1 instance, never cleared (and a deadband-0 control that does chatter); one 135 °C sample → 0 alarms; every ISA-18.2 transition emitted once; escalation re-arms UNACK                                                                               |
| Ingest       | `apps/server/test/p5/ingest.test.ts`, `seed.test.ts`, `outage.test.ts`, `gap.test.ts` | Reorder 1, 3, 2 → applied 1, 2, 3; late rows stored `UNSCORED` with no alarm transitions; replaying the full seeded stream changes no row and no rollup; 20-min outage at ×60 → `COMMS.STALE`, restricted HI, `retrospective` flush; a 5 sim-h gap within 0.3 K of a gap-free run |
| Scenarios    | `apps/server/test/scenarios/p4-scenarios.test.ts`                                     | **100-seed sweep, 3 sim-days, noise on → zero warning-or-above alarms on every seed**; THERMAL_FAULT T1 → T2 → T3 (T2 day 1.42, T3 day 3.79 ± 0.05); ARCING `DGA.C2H2` at the first sample, gated D2 at +2 h, HI ≤ 30; COOLING `COOL.RESIDUAL` 40–55 sim-min after onset          |

**UI checks.** These are manual criteria, not unit tests. Status labels:

- **scripted**: driven against a running server through its API or SSE, with no browser
- **AI-checked in the browser**: run by the AI assistant in a real browser
- **seen in the demo**: visible in the recorded video
- **hand-checked**: done by me

| Check                                                        | Status                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ack flow: API, SSE and `/events`                             | scripted                                                                                                                                                                                                                                                               |
| Ack flow: table row and badge                                | seen in the demo                                                                                                                                                                                                                                                       |
| Chaos 2 min: no duplicate points, no extra alarms            | scripted                                                                                                                                                                                                                                                               |
| Playback counter while a live alarm arrives                  | scripted                                                                                                                                                                                                                                                               |
| Day −21 playback values (`/playback/state`)                  | scripted                                                                                                                                                                                                                                                               |
| Day −21 playback display                                     | seen in the demo                                                                                                                                                                                                                                                       |
| Colour by exception on a healthy screen; digit jitter at ×60 | open (demo segment 1)                                                                                                                                                                                                                                                  |
| Cooling-degradation colouring, Duval T1 → T2 → T3 in the UI  | hand-checked (28 Nov, P6)                                                                                                                                                                                                                                              |
| Kill server → RECONNECTING → `resync` without reload         | hand-checked (28 Nov, P6: RECONNECTING 3.9 s after the kill); AI-checked in the browser (29 Nov, built SPA on a spare port): RECONNECTING with the SIM clock frozen; after the restart, LIVE again 3.7 s after the restart command, on the new t0, with no page reload |
| Badge text contrast ≥ 4.5:1                                  | hand-checked (28 Nov, P6: ≥ 4.79); AI-checked in the browser (29 Nov): rendered severity/state badges 5.17–17.85:1 (critical/alarm 5.91, sensor 6.92, Ack button 5.17); token pairs ok 4.79, warn 4.84                                                                 |
| Keyboard-only run-through                                    | open                                                                                                                                                                                                                                                                   |

## Limitations

- **Slow faults show up later.** Below 15 ppm/day a thermal fault is caught later and may first be classified T2, not T1.
- **No rate alarms right after a cold start or a DGA outage.** For 12 sim-hours there are none, because the 24 h OLS slope needs ≥ 12 hourly samples. Level bands and the C₂H₂ check still work.
- **Old history is coarse.** Raw rows are kept only from t0−24 h; anything older is 4 points per hour (15-min rollups, avg/min/max; `min`/`max` are `null` where the rollup has no column).
- **No PD baseline for the first week of history.** The baseline is learned inside the seed at t0−23 d, so the HI for seeded days −30…−23 is restricted ("PD: no data").
- **Seeded alarms are acked by the seed, and labelled as such.** Alarms that returned to normal during the seed are acked by actor `seed`, never `operator`. An alarm still active at t0 stays unacknowledged.
- **Sensor-rule delays depend on speed.** They count samples: 3 samples = 3 s at ×1, 3 min at ×60. The stuck detector can't fire at ×1, because load never moves 0.1 pu in 30 s.
- **The healthy HI depends on boot time.** It is 93–96, depending on how much of the last 7 days was above 1.0 pu. The boot value 95.8 assumes none was.
- **The HI can flicker when C₂H₂ sits right at 3 ppm.** The DGA factor scores 0 (and the HI is capped at 30) when C₂H₂ > 3 ppm _and_ its 24 h slope is rising. The slope half has a margin (> 0.25 ppm/day), but the level half compares each noisy sample against 3 ppm with no hysteresis. When the true value sits at about 3 ppm (analyser σ ≈ 0.05 ppm), the score flips 0 ↔ 1 between hourly samples, and the HI switches 30 ↔ 72.2. Seen on day 5 of a 20 ppm/day THERMAL_FAULT in a dry run. The `DGA.C2H2` alarm itself doesn't chatter (6-sample off-delay). Not fixed.
- **Several values can't be traced to the standards themselves.** The DGA status logic, HI weights and bands are proxies or design choices, not utility-calibrated (see the research note's "What I could not verify").

## What production would change

- Ingestion from real IEDs through an IEC 61850/Modbus → MQTT gateway, with edge buffering (BRCB-style), device auth and TLS.
- TimescaleDB with a retention ladder: raw 7 d → 1-min 90 d → 1-h years. Continuous aggregates whose refresh window is wider than the expected lateness.
- Model calibration from heat-run tests and fibre-optic history (fit τo, Δθor, Δθhr). Online bias correction of the residual.
- The real IEEE C57.104-2019 tables (sealed vs free-breathing, O₂/N₂), IEC 60599 typical values, a utility-calibrated HI weighting.
- A fleet view (risk register), RBAC, alarm shelving and an audit export.
