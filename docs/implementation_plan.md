# Implementation Plan — Transformer Digital Twin (TX-01)

> **Companion to:** `architecture.md`. Section references (§) point there.  
> **Budget:** 10.5 h of planned work + 1.5 h buffer = 12 h.  
> **Deadline:** Sun 29 Nov 2026, 23:59 IST. **Target send: Sun 20:00 IST.**  
> **Rule for every phase:** write the tests from the architecture's expected values *before* asking AI for the implementation. The tests are your spec, and AI output has to pass them, not define them.

---

## 0. Calendar

| Slot (IST) | Phases | Hours | End-of-slot checkpoint |
|---|---|---|---|
| Fri 27, 22:45–23:30 (optional) | P0 Scaffold | 0.5 | `npm test` green on an empty suite. Docs skeletons committed |
| Sat 28, 09:00–12:30 | P1 Thermal + ageing · P2 DGA/Duval/PD · P3 Alarms + HI | 3.0 | **All domain tests green** (the core of the grade) |
| Sat 28, 13:30–16:30 | P4 Simulator · P5 Server | 2.5 (+0.5 slack) | Scenario tests pass. Seed ≤ 200 ms. API integration test green |
| Sat 28, 17:30–20:00 | P6 Web live view | 1.75 (+0.5 slack) | **Local end-to-end works**: live dashboard + one alarm via fault injection |
| Sat 28, 20:30–21:00 | RESEARCH_NOTE first draft (part of P9) | 0.5 | Draft committed |
| Sun 29, 09:30–12:30 | P7 Alarms UI + playback + drawer · P8 Deploy | 1.5 (+1.0 buffer) | **Public URL works after a cold start** |
| Sun 29, 13:30–16:00 | P9 remaining docs + demo video | 0.75 (+0.5 buffer) | Video uploaded. All docs final |
| Sun 29, by 20:00 | Submit | — | Email sent (subject `GBPUAT take-home \| Software \| <Your name>`) |
| **Total** | | **10.5 h work + 1.5 h buffer** | |

If a slot overruns by more than 30 min, apply the **cut order** (§12) immediately rather than borrowing from the documentation slot.

---

## 1. How to work with AI and verify it (applies to every phase)

**Workflow per module:**
1. **You write:** the test file, with expected values copied from `architecture.md` (§4 tables marked [✓ calc]).
2. **AI writes:** the implementation, given the exact equation block or contract from the architecture.
3. **You read** every formula line against the architecture equation and check **units** (minutes vs seconds vs hours is the #1 bug source in this project).
4. **Mutation check:** change one constant by hand (e.g. `6` → `5` in the ageing formula, `<` → `<=` on a Duval boundary). At least one test must fail. If none does, the test is too weak: strengthen it, then revert the mutation.
5. **Log it** in `AI_NOTE.md` (template in §11).

**Known traps to check AI output for:**

| Area | Trap |
|---|---|
| Thermal Euler | Uses `dt` in seconds while τ is in minutes. Or initialises θo at ambient instead of steady state, which gives a huge fake transient at boot |
| Duval | `≤` vs `<` on boundaries. Swapped axes in the x/y projection |
| better-sqlite3 | It is **synchronous**: an AI that writes `await db.run()` is pattern-matching on another library. `ON CONFLICT DO NOTHING` → check `info.changes` |
| Express 5 | Async handlers propagate errors natively. Don't add an unused `express-async-errors` |
| SSE | Compression middleware buffers the stream. Missing `res.flushHeaders()`. Not cleaning up on `req.on('close')` → leaked listeners |
| EventSource | React StrictMode double-mounts → two connections in dev. Close in the effect cleanup |
| ECharts | Re-creating instances on every render. Use one instance + `setOption` + `dispose()` on unmount |
| Floating time | Comparing sim timestamps with `Date.now()` anywhere in the domain or ingest. All time must come from `SimClock` |

---

## P0 — Scaffold, config, docs skeletons (0.5 h)

**Checklist**
- [ ] `git init`, npm workspaces: `packages/domain`, `apps/server`, `apps/web`. TypeScript `strict`, ESLint + Prettier, Vitest (+ `fast-check` for property tests)
- [ ] `config/tx-01.json` holding everything from architecture §1.1, §4.1 (twin + plant params), §4.4 bands/rates, §4.7 weights, §4.8 rule catalogue, §5 scenario presets. Each numeric entry has a `"src"` tag (`verified|check|design`)
- [ ] `packages/domain/src/config.ts`: a zod schema for the config file. Boot fails loudly on an invalid config
- [ ] Skeleton files: `README.md`, `RESEARCH_NOTE.md`, `AI_NOTE.md` (with the log table from §11), `docs/DECISIONS.md`
- [ ] Copy `architecture.md` and `implementation_plan.md` into `/docs`
- [ ] GitHub repo (public or link-viewable), first commit

**Seed `DECISIONS.md` now** (dated entries, so the interview log is real, not reconstructed):
- **27 Nov:** Express over Fastify (you overrode the AI's default: familiarity > micro-performance at this scale)
- **27 Nov:** SSE over WebSocket (changed from the research doc's WebSocket default)
- **27 Nov:** tiered seed (your proposal) adapted to store min/max rollups
- **27 Nov:** two-stage thermal model, oil-side cooling failure

**Verify**
- `npm run test` and `npm run typecheck` pass in all workspaces
- Loading the config with one weight deleted → boot error message names the missing field

---

## P1 — Thermal model, ageing, forecast, derate (1.0 h)

**Files:** `domain/src/thermal.ts`, `ageing.ts`, `forecast.ts` + tests

**Checklist**
- [ ] `steadyState(params, S_MVA, ambient, stage)` and `step(state, inputs, dtSec, params)` per §4.1 (two-stage: oil uses the stage rating, the winding uses the ONAF rating)
- [ ] `ThermalModel` class: holds state, switches the oil parameter set on `fan_cmd` change without resetting state, guards NaN inputs (§8)
- [ ] `ageingRate(θh)`, `accumulate(L, V, dtH)`, `lolPct`, `rulNominalYears`, `dpIllustrative` per §4.2
- [ ] `forecastTimeToLimits(model, loadPu, ambient, horizonMin=360)` and `recommendDerate(ambient, limit=110, conservative)` (bisection) per §4.3

**Verification criteria** (tests encode the §4.1/§4.2 tables, tolerance ±0.2 °C or ±1 min):
- [ ] Steady state at θa = 30 °C: K = 0.8/1.0/1.3 → θh 88.2 / 108.0 / 142.0 °C, θo 68.7 / 82.0 / 105.4
- [ ] Step 0.8 → 1.3 pu: crossings at 5 / 12 / 22 min, θh(120 min) = 138.1 °C
- [ ] Overload 1.4 pu from 18:00 with the A3 ambient (conditions per §4.1): 98/110/120/140 °C at 12/19/30/146 min (±1 min; ±3 min for 140 °C) [revised 28 Nov, independent re-implementation]
- [ ] Normal Nov day, twin: fans always on → peak θh 88.7 °C; with the 65/50 °C controller → 93.4 °C (±0.2), zero thermal alarms [revised 28 Nov, independent re-implementation]
- [ ] Healthy residual ≤ 3.5 K steady across 40–150 MVA, and throughout an 8 h 0.8 → 1.4 pu step [revised 28 Nov, independent re-implementation]
- [ ] Fan-failure residual (plant ONAN oil vs twin ONAF, 85 MVA, 18 °C): 7.1 K @15 min, 19.7 K @60 min (±0.3)
- [ ] Fan failure: plant ONAN steady 127.05 °C, twin ONAN steady 124.59 °C (±0.3) [revised 28 Nov, independent re-implementation]
- [ ] V(92/98/104/110/120/140) = 0.50/1/2/4/12.70/128
- [ ] DP: L = 0, 20 %, 50 %, 100 % → 1000, 556, 333, 200
- [ ] Derate @18 °C: 112.9 MVA normal, 76.7 MVA conservative (±0.5)
- [ ] **Step-size invariance:** running 1 h at dt = 1 s vs dt = 60 s gives θh within 0.3 K (proves the Euler step is in correct units). Property test over the envelope (load step 0–1.5 pu, θa −10…45 °C, either stage): within 0.5 K [revised 28 Nov, independent re-implementation]
- [ ] Mutation check passes (change τw or the 6 K constant → some test fails)

---

## P2 — DGA detection, Duval (gated + incremental), PD (0.75 h)

**Files:** `domain/src/dga.ts`, `duval.ts`, `pd.ts` + tests

**Checklist**
- [ ] `gasBand(gas, ppm)` (L1–L4 table), `olsSlopePerDay(samples, window=24h)` (needs ≥ 12 samples, else `null`) [revised 28 Nov, OLS cold-start fix], `c2h2Check(prev, cur)`
- [ ] `dgaStatus(sample, rates)` → 1 | 2 | 3 per §4.4
- [ ] `duvalClassify(ch4, c2h4, c2h2)`, `duvalXY`, exported `DUVAL_ZONES` polygons (shared with the web app)
- [ ] `duvalGate(status, rateExceeded, sum)`. `incrementalGases(current, baselineMedian)`. Episode open/close logic
- [ ] `co2CoRatio` → `PAPER_INVOLVED` reason when < 3 and CO rising
- [ ] `PdBaseline` (median of 1-h means over the seed window) and `pdRatio`

**Verification criteria**
- [ ] One point per zone from §4.4 classifies correctly: PD (99, 0.5, 0.5), T1 (85, 13, 2), T2 (60, 38, 2), T3 (25, 72, 3), D1 (40, 10, 50), D2 (15, 30, 55), DT (60, 30, 10)
- [ ] **Property test** (fast-check, 10k samples): the rule classifier equals point-in-polygon membership on `DUVAL_ZONES`. Zone polygon vertices each sum to 100
- [ ] Healthy background (20, 10, 0.3) classifies as T2 **but** `duvalGate` returns false for Status 1. Both asserted, with a comment explaining why
- [ ] OLS: 24 h of constant 50 ppm with ±3 % noise → |slope| < 2 ppm/day (no false rate alarm). A linear +8 ppm/day ramp → slope 8 ± 0.5
- [ ] C₂H₂ 0.3 → 1.4 ppm triggers. 0.3 → 0.5 does not
- [ ] Status: all L1 → 1. One gas in L2 → 2. One gas > L3 → 3. L2 + rate → 3

---

## P3 — Data quality, alarm engine, health index (1.25 h)

**Files:** `domain/src/quality.ts`, `alarms.ts`, `hi.ts`, `codes.ts` + tests

**Checklist**
- [ ] Quality rules: spike, stuck (with the load-moved condition), stale (with the speed-scaled floor, §4.6)
- [ ] `AlarmEngine`: rule definitions from config. Per-rule state (`NORMAL/ACTIVE_UNACK/ACTIVE_ACK/RTN_UNACK`), on/off delays in **sim time**, deadband, severity ladder with escalation re-arming unack, dedup + `count` + `peak`, `ack(id)`, the `retrospective` flag. Emits transition events (for `alarm_events` and SSE)
- [ ] Explanation builder: produces `AlarmExplanation` (§4.8) with standard ref + confidence + evidence + codes + recommendation (derate target from P1)
- [ ] `computeHealthIndex(inputs)`: factor scores (§4.7 table), weighted sum, cap at 30 if any 0, restricted flag, band, `principalFinding`, `findings[]` with the code catalogue in `codes.ts`
- [ ] Rolling helpers: 24 h max θh via a **monotonic deque** (O(1) amortised). 7-day %-time above 1.0 pu via a running counter. Both are worth naming in the interview as the DSA you used

**Verification criteria**
- [ ] **Chatter test:** a value oscillating ±1 K around 120 °C for 2 h → exactly **1** alarm instance, never cleared (deadband 2 K). Run at alarm severity with a slow (20-min) oscillation as well as the 1-min one, plus a deadband-0 control that does chatter [revised 28 Nov]
- [ ] **Spike test:** one 1-minute sample at 135 °C → **0** alarms (5-min on-delay)
- [ ] **Lifecycle test:** raise → ack → clear → NORMAL. Raise → clear before ack → RTN_UNACK → ack → NORMAL. Every transition is emitted once
- [ ] **Escalation test:** 112 → 125 °C → one instance, severity warning → alarm, state back to ACTIVE_UNACK even if acked at warning
- [ ] **Residual test:** a residual of 7.5 K for 29 min → no alarm. 31 min → alarm
- [ ] HI at the boot inputs (all 4, life 3) = **95.8, Very Good**
- [ ] **Cap test:** DGA factor 0 with others perfect → HI ≤ 30 and principal finding = DGA
- [ ] **Monotonicity property test** (fast-check): worsening any single factor input never raises HI
- [ ] Restricted flag set when any input is stale. Principal finding is still computed
- [ ] Every alarm in the catalogue produces an explanation with a non-empty `standardRef` and at least one evidence line

**Doc checkpoint:** add AI_NOTE entries for P1–P3. Record the fan-model correction as an "overruled AI" candidate, with the before/after residual numbers.

---

## P4 — Simulator, scenarios, chaos transport (1.0 h)

**Files:** `server/src/sim/{clock,rng,plant,load,ambient,gas,pd,devices,scenarios,chaos}.ts` + tests

**Checklist**
- [ ] `SimClock`: speed ∈ {1, 60, 600, 3600}, pause, substep splitting (n = ceil(speed/60)), drift-corrected 1 Hz loop
- [ ] Seeded PRNG (mulberry32) with **separate streams per subsystem** (load, ambient, gas, PD, chaos), so enabling chaos doesn't change the physics sequence
- [ ] Plant: load profile + AR(1) noise, ambient, fan controller (65/50 °C), thermal with plant parameters, gas ODE (§4.4), PD process, sensor noise
- [ ] Devices: `edge-1` (frame per substep, seq++), `dga-1` (hourly). Outage buffering → flush with `buffered:true`
- [ ] Scenarios per §5 (all six), each a parameter override with severity + optional duration. Recorded as `scenario_events`
- [ ] Chaos transport per §5 (dup, reorder, late, outage)
- [ ] ControlAdapter: `FANS_FORCE_ON`, `DERATE`, `CLEAR`

**Verification criteria**
- [ ] Determinism: two runs with seed 42 for 3 sim-days produce byte-identical frame streams (hash compare)
- [ ] A normal 3-day run (65/50 °C fan controller): (a) noise off → plant peak θh **95.45 ± 0.2 °C**; (b) 100-seed sweep with noise on → **zero alarms of warning severity or above on every seed** [revised 28 Nov]
- [ ] `THERMAL_FAULT` at **20 ppm/day**, ×3600, for 5 sim-days → the incremental Duval sequence visits **T1 → T2 → T3** in order; noise-free T2 at day 1.42, T3 at day 3.79 (±0.05 d) [revised 28 Nov]
- [ ] `ARCING` → `DGA.C2H2` critical and Status 3 at the first sample after onset; gated Duval D2 at the second sample (+2 h), because of the 2-sample gate on-delay; HI DGA factor 0 and HI ≤ 30 (Very Poor) by +2 h [revised 28 Nov]
- [ ] `COOLING_DEGRADATION` sev 1.0 at ~85 MVA → `COOL.RESIDUAL` alarm between 40 and 55 sim-min after onset
- [ ] Chaos with `dupRate = 1.0` → every frame arrives twice (counter check in P5)

---

## P5 — Server: ingest pipeline, SQLite, seed, REST, SSE (1.5 h)

**Files:** `server/src/{ingest,db,seed,api,sse,app,main}.ts` + `server/test/*.test.ts` (supertest)

**Checklist**
- [ ] DB init: delete the old file, apply the DDL from §6.3 (WAL), prepared statements
- [ ] Ingest: zod validation (§6.2) → per-device reorder buffer (contiguous release, 2 s gap timeout) → classify (§7.2) → persist (upsert + rollup merge when `changes = 1`) → apply to the twin core (in-order/buffered only) → enqueue SSE events. Counters for `/stats/ingest`
- [ ] Twin core orchestration: per frame → quality → thermal model → residual → ageing → alarm engine. Per DGA → status/rates/gate/Duval → alarms. Every 15 sim-min → HI snapshot + forecast
- [ ] Seed per §3.2 (30 d with tiered storage + 2 seeded incidents + PD baseline). Log `seed_ms`
- [ ] REST endpoints from §6.4. Bucket selection for `/telemetry`. `/playback/state?at=` reconstruction
- [ ] SSE per §6.5: event ids, 600-event ring buffer, `Last-Event-ID` + `?since=`, `resync`, 15 s heartbeat, no compression on the route, cleanup on close
- [ ] Tick loop per §2.3, one DB transaction per tick
- [ ] Express serves `apps/web/dist` with SPA fallback

**Verification criteria**
- [ ] **Idempotency:** replay the entire seeded frame stream (both tiers, via the seed watermark [revised 28 Nov]) a second time → telemetry/DGA row counts unchanged, `telemetry_15m` values unchanged (checksum), `duplicates` = number of frames
- [ ] **Seed rollup equivalence [revised 28 Nov]:** the same rows merged in memory vs per frame through the live DB path → identical `telemetry_15m` rows
- [ ] **Gap substeps [revised 28 Nov]:** a 5 sim-h gap at constant inputs → θh finite and within 0.3 K of a gap-free run; ×3600 with chaos late on for 30 wall-s → no NaN, no thermal alarm in the normal state
- [ ] **Reorder:** feed seq 1, 3, 2 within 2 s → the model applies 1, 2, 3 (spy on the apply order). `reordered = 1`
- [ ] **Late:** feed seq 10…20, then 15 again with different values → stored row unchanged (PK wins). Feed an unseen-but-old seq (gap filled after timeout) → row `arrival='late'`, `hotspot_model_c IS NULL`, quality bit `UNSCORED` set [revised 28 Nov], no alarm transitions
- [ ] **Outage (at ×60; at ×3600 a 20-min outage never goes stale):** 20 sim-min outage → `COMMS.STALE` raised + HI restricted. Flush → rows `arrival='buffered'`, alarms raised during the flush have `retrospective=1`, stale clears
- [ ] **Validation:** `load_pu = 5` → rejected, counter++, nothing stored. Future `eventTs` (> simNow + 5 s) → rejected
- [ ] **Chaos dup (deferred P4 criterion):** `dupRate = 1.0` → every frame arrives twice, `duplicates` = frames duplicated
- [ ] **Seed:** `seed_ms ≤ 200` on your laptop (log it), best of 3 warm. If over, relax to ≤ 1.5 s with a logged reason [revised 28 Nov: was 1 s]; never cut alarm history [revised 28 Nov]. Row counts [revised 28 Nov]: 2,880 or 2,881 rollups depending on t0 alignment, plus the open bucket (asserted as invariants: contiguous, Σ n = frames through the core, t0 frame in the open bucket; first live frame t0 + dt, seq = last seed seq + 1), 4,980 raw edge rows, ≈ 46,740 edge frames through the core, 720 DGA rows, 2,880 HI snapshots. Seeded day −21 contains `THERM.HS` alarm transitions; day −12 contains a `PD.LEVEL` warning; no `COMMS.STALE` in seeded history; no RTN_UNACK left at t0 (seed-acked, actor `seed`); incidents at local 18:00 / 02:00 for any t0
- [ ] **SSE restart [revised 28 Nov]:** a `Last-Event-ID` from an earlier process → `resync`
- [ ] **API integration:** POST `ARCING` scenario at ×3600 → within 5 wall-s, `GET /alarms?state=active` contains `DGA.C2H2` with an explanation citing IEEE C57.104
- [ ] **SSE manual check:** `curl -N localhost:3000/api/v1/stream` shows `snapshot` then 1 Hz `tick`. Kill and reconnect with `-H "Last-Event-ID: <n>"` → missed events replayed
- [ ] `/telemetry` over 30 d returns ≤ 1,500 points with avg/min/max. Over 1 h returns 1-s or 5-s buckets. Over 2 d → buckets ≥ 15 m, no empty first day [revised 28 Nov]

**Doc checkpoint:** README "How to run" (dev + Docker) and API table. AI_NOTE entries for ingest/SSE.

---

## P6 — Web: design system + live view (1.75 h)

**Files:** `apps/web/src/{styles/tokens.css, store.ts, api.ts, sse.ts, components/*, panels/*}`

**Checklist**
- [x] Tokens + base CSS from §9.2/§9.3 (tabular-nums utility, fixed-precision formatters in one `format.ts`)
- [x] Zustand store: `mode: 'live' | 'playback'`, live snapshot, ring buffers (3,600 points), alarms, connection state
- [x] SSE client: snapshot/tick/alarm/health/dga/scenario/clock/resync handlers, reconnect state, `?since=` on manual reconnect, StrictMode-safe
- [x] Top bar (asset header, live indicator, SIM clock, speed segmented control, playback toggle, unack badge, drawer button)
- [x] Band 1: HI gauge (SVG) + principal finding with details, schematic SVG (component colouring rules §9.5), KPI tiles (load/MVA/A, loss of life + 24 h equivalent, RUL nominal + DP illustrative)
- [x] Band 2: hot-spot chart (ECharts: measured/model/band/load, threshold markLines, forecast readout), Duval panel (SVG from `DUVAL_ZONES`, gate banner, trajectory, gas table), PD panel
- [x] Range tabs on the hot-spot chart (1 h/24 h/7 d/30 d) fetching `/telemetry`

**Verification criteria**
- [ ] **Colour-by-exception audit:** in the healthy state, take a screenshot. The only saturated colours visible should be the green HI arc, the green OK/LIVE dots and blue controls. No red or amber anywhere
- [ ] **Jitter check:** at ×60, watch the KPI tiles for 30 s. No horizontal shift of digits (tabular-nums + fixed precision)
- [ ] Every number on screen has a unit. Every threshold line has a label with its source
- [ ] Inject `COOLING_DEGRADATION` → the fans/radiator region and windings turn amber/red only as the corresponding alarms raise. The residual area appears on the chart
- [ ] Duval shows "Not evaluated: DGA normal" when healthy. During `THERMAL_FAULT` the trajectory moves T1 → T2 → T3
- [ ] Kill the server → indicator goes to **RECONNECTING** (slate) within ~5 s and the live timestamp freezes. Restart → `resync` → recovers without a page reload
- [ ] Contrast spot-check with browser devtools on badge text (≥ 4.5:1)

**Checkpoint (Sat ~21:30):** record a rough 1-minute screen capture of local end-to-end as insurance.

---

## P7 — Alarm table, playback, simulator drawer (1.0 h)

**Checklist**
- [x] Alarm table (§9.5): Active/History tabs, sort order, severity badge (icon + text), UNACK bold, expand row → evidence/codes/recommendation, Ack button (optimistic; rolled back on 500, a 409 refetches the row instead [revised 28 Nov, P7 decision 1]), `backfilled` tag, recommendation action with a confirm popover
- [x] Playback: toggle, banner `PLAYBACK MODE — Viewing <ts> | n new live alarms | Return to Live` [revised 28 Nov, P7 decision 2: counts alarm raises + escalations], scrubber with range presets and markers from `/events`, debounced `/playback/state?at=`, play ▶ at 1 h/s, chart cursor. `L` key returns to Live
- [x] Simulator drawer: scenario cards (inject/clear, severity), chaos toggles + outage button (the outage demo must run at ×60: at ×3600 a 20-min outage never goes stale), live ingest counters, control actions, speed duplicate. Labelled "Simulation — not part of operator view"

**Verification criteria**
- [ ] Ack flow end to end: UNACK → ACK reflected in the table, the badge count and `alarm_events` (`GET /events`). _API part scripted 28 Nov: POST 200 → ACTIVE_ACK, `/state` unack 2 → 1, SSE `alarm` ACTIVE_ACK, `/events` operator row, retry → 409; table and badge need the browser check_
- [ ] Scrub to day −21 at 19:30 → banner shows that timestamp, the hot-spot panel shows ~120+ °C, the alarm table shows the alarms active **at that time**, and the HI gauge shows that snapshot. Return to Live restores live values within 1 s. _API part scripted 28 Nov: `/playback/state` 15-min avg 141.8 °C (max 143.3), THERM.HS critical + LOAD.OVER alarm active, HI 30.0 Very Poor; display and the 1 s return need the browser check_
- [x] While in playback, inject an alarm via the API → the banner counter increments, the playback view does not change. _Scripted 28 Nov with the real reducer on the live SSE stream: OVERLOAD 1.5 pu → 10 live alarm events, counter 9 (the RTN not counted), `selectView` byte-identical before and after_
- [x] Chaos on (dup + reorder + late) for 2 min → the counters increase, the charts show no duplicated points, no extra alarms. _Scripted 28 Nov at ×60: duplicates +1, reordered +3, late +1, gaps +1; 0 duplicate raw ts, `/telemetry` strictly increasing, 0 alarms raised, the late row stored with `UNSCORED`_
- [ ] Keyboard-only run-through: open the drawer, inject a scenario, ack an alarm, toggle playback

## P8 — Docker, deploy, CI (0.5 h)

**Checklist**
- [x] Multi-stage `Dockerfile` (§10), `.dockerignore`, `render.yaml` with the health check path. _29 Nov: three stages on `node:22-slim` (`npm ci --ignore-scripts` + in-memory better-sqlite3 smoke, compiled JS, server-only prod deps), non-root `node`, `DB_PATH=/app/data/twin.db`; image 392 MB (329 MB base); `render.yaml` free / singapore / `/api/v1/healthz`; `docker-compose.yml` boots to `/healthz` 200 in 2.7 s_
- [x] GitHub Actions: `npm ci`, lint, typecheck, test, build. _29 Nov: `.github/workflows/ci.yml` plus a Docker job (build, boot, route/SSE smoke, graceful stop); perf tests moved to `npm run test:perf` (seed best 870.8 ms Windows / 1,123.4 ms Linux, plant 30 d 57.8 / 69.7 ms) [revised 29 Nov, P8 f]_
- [x] Deploy to Render free. Set env vars. Confirm the SSE route isn't compressed. _29 Nov: <https://tx-01-twin.onrender.com/> from the Blueprint; `seedMs` 17,610; `twin-check smoke` all PASS, no `Content-Encoding` on `/stream` (Cloudflare strips `X-Accel-Buffering`, ticks still 1 Hz)_

**Verification criteria**
- [x] `docker build && docker run -p 3000:3000` works locally: UI, stream and API on one origin. _29 Nov `tools/p8/container-check.sh`: `/healthz` 200 in 4.0 s, `/state` JSON, `/` and a deep link → SPA, `/api/v1/xyz`, `/api`, `/api/` → JSON 404, `/stream` no `Content-Encoding`, snapshot + 32 ticks in 32 s + 2 heartbeats, `docker stop` exit 0 in 1.4 s. At `--cpus=0.1 --memory=512m`: `/healthz` 200 in 98.6–119.4 s, ×60 2 min +1 overrun, ×3600 0, peak RSS ≈ 145 MB_
- [x] The public URL loads after a cold start (wait out the 15-min sleep, then time the wake-up and note it in the README). _29 Nov `twin-check coldstart 16`: no requests for 16 min, then first request → `/healthz` 200 in 43.8 s (`uptimeS` 25, `seedMs` 18,482: a fresh boot); README says about 45 s. `sseidle`: an open stream alone does not keep it awake (cut at 15 min). Strict ARCING on a fresh boot: `DGA.C2H2` 1.0 s after injection, IEEE C57.104-2019 [revised 29 Nov]_
- [x] The stream stays connected 10+ min on the deployed URL (heartbeats visible in the devtools EventStream tab). _29 Nov `twin-check stream` 10 min: 600.1 s, no drop, 600 ticks, 40 heartbeats 14.9–15.1 s apart (scripted, not the devtools tab)_
- [x] CI badge green on `main`. _29 Nov: run 46231512452, both jobs success (~70 s); badge in the README_

**Risk notes:**
- `better-sqlite3` native build: use `node:22-slim` and install `python3 make g++` in the build stage only if prebuilt binaries fail.
- If Render keeps cutting the stream, the fallback is polling `/state` every 2 s behind a flag. Document it if used.

---

## P9 — Documentation + demo video (1.25 h: 0.5 h Sat evening + 0.75 h Sun)

**README.md** (checklist):
- [ ] What it is: the "digital shadow + inference + simulated return path" claim, the maturity table, the stated fidelity
- [ ] Quick start: `npm i && npm run dev`, `docker compose up`, deployed URL + cold-start note, video link
- [ ] Architecture overview: the Mermaid diagram (copy from §2.1) + 10-line explanation. Link to `docs/architecture.md`
- [ ] Assumptions table (§1.1), limitations, what production would change (§12)
- [ ] Late/duplicate/out-of-order handling summary (§7). This is the interview question
- [ ] Testing: how to run, what is covered (list the headline tests)

**RESEARCH_NOTE.md** (1–2 pages):
- [ ] What you studied (twin vs shadow, IEC 60076-7, DGA + Duval, PD trend alarming, HI per CIGRE, ISA-18.2, ISA-101, RM EYE modules) with links (§13)
- [ ] Why the design follows from it (transformer, physics over ML, gated Duval, HI ≠ alarms, rate > level, time acceleration)
- [ ] **"What I could not verify"**: paywalled IEEE/IEC tables, [C]-tagged values, the tutorial video that couldn't be fetched

**AI_NOTE.md**:
- [ ] Finalise the log table (§11). Pick **one primary "overruled AI"** story to tell in the interview, with evidence (test, numbers)

**DECISIONS.md**: make sure "one decision I changed my mind on" has a crisp entry (WebSocket → SSE is the strongest).

**Demo video (3–4 min) script:**
1. (0:00) Healthy asset at ×60: calm grey screen, HI 96 Very Good, measured vs model hot spot tracking within ~2 K, Duval "not evaluated."
2. (0:30) Inject **cooling degradation** → residual grows → `COOL.RESIDUAL` alarm with explanation → recommendation "derate to 0.77 pu" → apply → hot spot falls. *"The twin inferred a fault no sensor reports."*
3. (1:30) ×3600, inject **thermal fault** → rate alarms → Duval trajectory T1 → T2 → T3 → HI drops to Poor with principal finding and codes.
4. (2:15) **Arcing** → C₂H₂ critical → HI capped ≤ 30 (show why: worst-case override).
5. (2:45) **Chaos + outage, at ×60** → stale, HI restricted → flush → backfilled rows, ingest counters show duplicates/late handled.
6. (3:15) **Playback** to day −21 overload: banner, scrubber markers, alarms active at that time. Return to Live.
7. (3:40) Close on the architecture diagram + "what production would add."

**Verify:** proofread. All links "anyone can view." Fresh-clone test: follow your own README on a clean folder.

---

## 10. End-to-end acceptance checklist (run before sending)

| # | Requirement (brief) | Evidence |
|---|---|---|
| 1 | Live health view from simulated temperatures, load, DGA, PD | Live dashboard on the deployed URL + video segment 1 |
| 2 | Alerts when health degrades, explained against standards | Alarm table explanations with standard refs + HI reason codes (video 2–4) |
| 3 | History you can look back through | Range tabs + playback mode (video 6) |
| 4 | Research note | `RESEARCH_NOTE.md` with sources + "could not verify" |
| 5 | Repo + deployed link or video + README | All three |
| 6 | AI note with one overrule | `AI_NOTE.md` |
| 7 | Interview readiness | `DECISIONS.md` + you can explain §4.1, §4.7, §7 on a whiteboard without notes |
| — | Quality gates | CI green. Tests: thermal, Duval property, HI monotonicity, alarm chatter/spike, ingest idempotency/reorder/late |

---

## 11. AI_NOTE log template (fill as you go, not at the end)

| Date / phase | What AI produced | How I verified it | Outcome |
|---|---|---|---|
| 27 Nov / design | Thermal parameter table, initial fan-failure model | Re-simulated: the first model scaled the winding gradient too → +24 K in 15 min, unphysical | **Overruled**: oil-side-only cooling loss; residual now 7 K @15 min, ~41 K @4 h |
| 27 Nov / research | "Ageing ≈ 10× at 120 °C" in notes | Computed 2^((120−98)/6) = 12.7 | **Overruled** |
| 27 Nov / design | AI recommended Fastify | — | **I overruled AI**: Express, for familiarity |
| 27 Nov / design | Palette usage | WCAG ratios computed (#D97706 on white = 3.19) | Adjusted: tinted text pairs for status text |
| … / P1 | `thermal.ts` | Tests vs §4.1 table, step-size invariance, mutation check | ✓ / ✗ (+ what you fixed) |

---

## 12. Cut order (if behind schedule)

Cut from the top. **Never cut:** alarm/HI/ingest tests, history view, playback banner, README/RESEARCH/AI notes.

1. Playback ▶ auto-play animation (keep the scrubber)
2. Chaos UI knobs (keep the API + the outage button)
3. Forecast "time to 120 °C" readout
4. Derate one-click action (keep the recommendation text)
5. DP illustrative readout
6. Incremental Duval (fall back to gated cumulative and note it in the README)
7. Schematic detail (reduce it to tank + windings + fans)

## 13. Stretch goals (only with buffer left, in order)

1. Online residual bias calibration (RM "thermal model recalibration")
2. `IngestAdapter` over MQTT (Mosquitto in docker-compose)
3. IEC 60599 gas-ratio cross-check panel
4. Fleet aggregate page with three seeded transformers ranked by HI
