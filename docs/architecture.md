# Architecture — Transformer Digital Twin (TX-01)

> **Asset:** one oil-immersed power transformer, 132/33 kV, 60/100 MVA ONAN/ONAF  
> **Build:** Rugged Monitoring GBPUAT take-home, Software track (inspired by RM EYE, not a clone)  
> **Status:** Phase 2 design, frozen for implementation on 27 Nov 2026  
> **Stack:** TypeScript end to end: Node 22 LTS + Express 5, better-sqlite3, zod, React 18 + Vite, ECharts, Zustand, Vitest

Every number in this document carries a **confidence tag**, so you can defend it in the interview:

| Tag | Meaning |
|---|---|
| **[V] Verified** | Read in a fetched, cited source |
| **[C] Check** | Widely reproduced from a paywalled standard but not confirmed against the original text. Kept configurable and labelled in the UI |
| **[D] Design choice** | A sensible engineering default that no standard prescribes. Documented and configurable |
| **[✓ calc]** | Recomputed by script during design (`verify*.py`). These become unit-test expectations |

---

## 1. What this system is and is not

**Claim (README wording):** *"A digital shadow of one transformer with model-based inference and a simulated return path."*

- Data flows automatically from asset to model (simulated sensors → ingest → twin core). That is the **shadow** level.
- The twin **computes what sensors cannot see**: the IEC 60076-7 hot-spot "virtual sensor," the paper ageing rate, loss of life, the DGA fault class and an explained health index.
- A **simulated return path** (fans forced on, derate to X pu) acts back on the simulated asset. That is the step toward a true twin. In production this would be a recommendation to the operator or SCADA, never a blind write.
- Stated fidelity (Digital Twin Consortium wording, "specified frequency and fidelity"): **physics step ≤ 60 s of simulated time. IEC 60076-7 differential thermal model, two-stage cooling. Rule-based DGA/PD/HI analytics.**

| Maturity level | Reached? | Feature |
|---|---|---|
| 1. Descriptive | Yes | Live values, trends, history |
| 2. Diagnostic | Yes (core) | Virtual hot spot, ageing, Duval class, health index with reason codes |
| 3. Predictive | Partly | Time-to-limit forecast at current load. Remaining-life estimate |
| 4. Prescriptive | Simulated | Derate recommendation + fans-on / derate actions applied to the simulator |

**Out of scope (documented, not built):** IEC 61850/Modbus gateway, MQTT, auth/multi-user, multiple assets/fleet view, bushings, OLTC, moisture, PRPD patterns, 3D view, ML.

### 1.1 Assumptions (copy into README)

| # | Assumption | Tag |
|---|---|---|
| A1 | 132/33 kV, **60 MVA ONAN / 100 MVA ONAF**, YNd11, free-breathing conservator, non-thermally-upgraded Kraft paper | [D] |
| A2 | "pu" load is referenced to the **100 MVA ONAF** rating. LV current is derived from nominal 33 kV (I = S/(√3·V), 1,750 A at 100 MVA [✓ calc]). Voltage is not simulated | [D] |
| A3 | Site: Pantnagar, late November. Ambient = 17 °C mean ± 7 °C daily swing, peak at 15:00 | [D], low confidence |
| A4 | In service 15 years. Insulation life consumed at boot: **28 %** of 180,000 h | [D] / [C] |
| A5 | Online DGA monitor samples every **1 simulated hour**. Edge monitor (temperatures, load, fan command, PD summary) samples every tick | [D] |
| A6 | One transformer, one operator, no authentication. Acks are attributed to `"operator"` | [D] |

---

## 2. System architecture

### 2.1 Component diagram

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

**The key boundary:** the twin core sees only what comes through `IngestAdapter`. It never reads the plant's internal state or parameters. The plant deliberately uses slightly different thermal parameters from the twin's model (§4.1), so the measured-vs-model residual is a real signal, not a tautology.

### 2.2 Components

| Component | Responsibility | Notes |
|---|---|---|
| `SimClock` | Owns simulated time. Advances `speed` sim-seconds per 1 s wall tick, in substeps of ≤ 60 s | Pausable. Drift-corrected with `performance.now()` |
| Plant model | "True" transformer: dual-stage thermal ODE, fan controller, gas generation/loss, PD process, sensor noise | Seeded PRNG (mulberry32), one stream per subsystem |
| Scenario engine | Applies faults as **changes to physical parameters** (cooling effectiveness, gas generation, PD activity, load) or to the sensor layer (stuck value) | Records `scenario_events` |
| Edge / DGA devices | Package readings into frames with monotonic `seq` per device. Buffer frames during outages and flush them flagged `buffered:true` (like IEC 61850 buffered reports) | |
| Chaos transport | Optional: duplicate (p), delay 1–3 ticks (p), delay beyond window (p), outage N sim-min | API- and drawer-controlled |
| Ingestion | Validate → dedupe → reorder → classify → persist → hand off to core | §7 |
| Twin core | Pure functions + small state objects. Deterministic. 100 % unit-testable | Package `@twin/domain`, shared with the web app for types and Duval geometry |
| Storage | SQLite file, rebuilt deterministically at boot | §6.3 |
| API | REST for queries and commands. SSE for push | §6.4–6.5 |
| Web | Live operator view + playback | §9 |

### 2.3 Runtime model

One Node process runs everything (single container on Render).

```
every 1000 ms (wall):
  n = ceil(speed / 60) substeps, dt = speed / n  (sim seconds, ≤ 60)
  for each substep:
      plant.step(dt) → edge.sample() → chaos.transport() → ingest.receive()
      (DGA device emits when its 1 h sim period elapses)
  ingest.flushReorderBuffers(nowWall)   // release gaps older than 2 s
  db.transaction(batch writes)           // one transaction per tick
  sse.publish('tick', aggregated frame: last + min/max over substeps)
```

- **Load per wall-second:** at most 60 edge frames (×3600 speed). Trivial for in-process code. Batched in one SQLite transaction.
- **UI update rate:** always 1 Hz, regardless of speed. At high speed the tick frame carries **min/max over its substeps**, so peaks are never decimated away.

### 2.4 Repository layout

```
/packages/domain        # pure TS: thermal, ageing, dga, duval, pd, quality, alarms, hi, codes, types
/apps/server            # express app, sim, ingest, db, sse, seed
/apps/web               # react + vite dashboard
/config/tx-01.json      # nameplate, thermal params (twin + plant), setpoints, HI weights, scenario presets
/docs                   # architecture.md, implementation_plan.md, DECISIONS.md
README.md  RESEARCH_NOTE.md  AI_NOTE.md  Dockerfile  render.yaml
```

---

## 3. Time model and seeding

### 3.1 Clocks

| Concept | Definition |
|---|---|
| **Sim time** | Epoch milliseconds owned by `SimClock`. Starts at the wall time of boot, **floored to the whole minute** (`t0`) [revised 28 Nov, see DECISIONS.md]. Every timestamp in data, API and UI is sim time, labelled **SIM** in the UI |
| **Wall tick** | Fixed 1 Hz loop |
| **Speeds** | ×1 (real time), ×60 (**default**: 1 sim-min per wall-s), ×600, ×3600. Pause |
| **Physics step** | `dt ≤ 60 s` sim. Stability requires `dt ≤ τw/2 = 3.5 min` (ONAF τw = 7 min) [C], so 60 s has a 3.5× margin |
| **Edge sample period** | One frame per substep: 1 s sim at ×1, 60 s sim at ×60 and above |
| **DGA sample period** | 1 h sim [D] |

### 3.2 Tiered seed (your Q7 refinement, adapted)

At boot the **real simulator runs through the real ingest + twin core** in fast-forward over 30 simulated days. Only storage resolution differs by age. Seeded alarms, HI snapshots and DGA classes are therefore genuine outputs, not fabricated rows.

| Window (relative to t0) | Physics step | Stored as | Rows |
|---|---|---|---|
| t0−30 d → t0−24 h | 60 s | **15-min rollups only** (avg/min/max per channel) | ≈ 2,784 rollups |
| t0−24 h → t0−1 h | 60 s | raw 1-min rows **+** rollups | 1,380 raw |
| t0−1 h → t0 | **1 s** | raw 1-s rows **+** rollups | 3,600 raw |
| DGA, all 30 d | 1 h | raw | 720 |
| Health snapshots | every 15 sim-min | raw | 2,880 |

[revised 28 Nov, see DECISIONS.md] **Totals:** `telemetry_15m` = **2,880 or 2,881** rows depending on t0 alignment, plus the open bucket: frames are stamped at step end, so the seed covers (t0−30 d, t0]; when t0 is on minute 14/29/44/59 that is exactly 2,880 full buckets, otherwise the first bucket is partial and the frame at t0 sits in the open bucket that the live run continues (2,881). Tests assert invariants, not the count: buckets contiguous, Σ n = edge frames through the core, the t0 frame in the open bucket; the first live frame is t0 + dt with seq = last seed seq + 1. The last 24 h has rollups too. Raw edge `telemetry` = **4,980** rows. Edge frames through ingest + core ≈ **46,740** (43,140 at 60 s + 3,600 at 1 s).

**Seed rules [revised 28 Nov, see DECISIONS.md]:**
- **Seed watermark.** `W_edge` = the last edge `seq` of the rollup-only tier, `W_dga` = 0, persisted in `ingest_watermark`. Ingest treats seq ≤ W as a duplicate without touching the DB (§7.2), so replaying the whole seeded stream is a no-op.
- **Seed rollups** are built in memory with the same pure merge function as the live path, then written once per bucket.
- **No `checkStale` during the seed.** The seed has no outages; "never applied" would otherwise raise COMMS.STALE at day −30. Stale checking starts on the first live tick.
- **PD baseline** is learned and set inside the seed at t0−23 d (§4.5).
- **Seed events never enter the SSE ring.** Seed history is read via REST.
- **Seed acknowledgement.** At the end of the seed, every open seeded alarm in RTN_UNACK is acknowledged with actor `seed` (`acked_by = 'seed'`, `acked_at` = seed end), written as a normal `alarm_events` transition, never as `operator`. An alarm still ACTIVE at t0 is left active.

**What I changed from your proposal and why:**
- **15-min buckets store min/max, not just a sample.** A 15-min average would erase a 6-minute hot-spot spike. Max is what matters for ageing and alarms.
- **The 1-s last hour is computed physics, not interpolation.** It is re-simulated at a 1-s step, which is valid because dt ≪ τw/2. It is not upsampled from minute data.
- **Older history stays at 1-min physics resolution in the computation.** Thermal time constants are minutes to hours, so finer steps add nothing there.

**Budget:** compute + insert ≤ **200 ms**, logged at boot as `seed_ms`. Basis: 46,800 thermal steps took 36 ms in pure Python [✓ calc]. JS is faster, and ~7,900 telemetry + ~3,600 other rows go in one prepared-statement transaction. **If over budget [revised 28 Nov, see DECISIONS.md]:** relax the budget to ≤ 1 s with a logged reason; measured 1.0–1.1 s, so ≤ **1.5 s** [revised 28 Nov, user decision]. Do **not** cut history: evaluating alarms only for the last 7 days would drop the day −21 overload alarms that the P5 seed check and the P7 playback demo need.

**Seeded incidents** (so history and playback have something to show):
Incident times are **site-local (IST) clock times** on the local calendar day N days before t0's local date [revised 28 Nov, see DECISIONS.md].
1. **Day −21, local 18:00–21:00:** overload 1.40 pu. Raises hot-spot info/warning/alarm, then clears.
2. **Day −12, local 02:00–08:00 (6 h) [revised 28 Nov, see DECISIONS.md]:** PD activity burst ×4 baseline. Raises a PD warning and a small H₂ rise that stays in band L1.

**Persistence caveat [revised 28 Nov, see DECISIONS.md]:** Render's free disk is ephemeral. On restart the seed regenerates **identically for the same t0**; the PRNG streams are identical regardless of t0, but the diurnal load and ambient phase follow t0's time of day. Operator acks and injected scenarios are lost. Stated in the README.

---

## 4. Domain models and formulas

### 4.1 Thermal model: IEC 60076-7 differential method, two-stage cooling

**Equations** (IEC 60076-7 §8.2 / Annex F). Top-oil equation [V] (arXiv 2501.16831). Hot-spot equations [C]:

```
k11·τo · dθo/dt     = Δθo,ss(S) − (θo − θa)
k22·τw · dΔθh1/dt   = k21·Δθhr·K^y − Δθh1
(τo/k22)·dΔθh2/dt   = (k21−1)·Δθhr·K^y − Δθh2
θh = θo + Δθh1 − Δθh2

Δθo,ss(S) = Δθor,stage · [(1 + R·Ks²)/(1 + R)]^x,   Ks = S / S_stage
K = S / S_ONAF   (winding gradient always referenced to ONAF rating)
Explicit Euler, dt ≤ 60 s.  Initialise at steady state for the first sample.
```

**Two-stage simplification [D]:** the oil equation uses the **active cooling stage** (ONAN: S_stage = 60 MVA, τo = 210 min; ONAF: S_stage = 100 MVA, τo = 150 min). The winding-gradient terms always use K against 100 MVA, because internal oil flow is "ON" in both stages. This keeps a fan failure acting on the oil side, as it does physically. My first draft scaled the winding gradient too, which made the hot spot jump by 24 K in 15 min. That was rejected as unphysical. It's a good AI_NOTE "overruled" candidate.

**Parameters** (`config/tx-01.json`):

| Param | Twin model | Plant ("true") | Source |
|---|---|---|---|
| x, y, R | 0.8, 1.3, 6 | same | [V] ONAN (SPEN), [C] ONAF |
| k11, k21, k22 | 0.5, 2.0, 2.0 | same | [V]/[C] |
| τw | 7 min | 7 min | [C] ONAF |
| τo ONAF / ONAN | 150 / 210 min | 165 / 231 min (+10 %) | [C] / [D] mismatch |
| Δθor (top-oil rise at stage rating) | 52 K | 53 K | [V] ONAN, [C] ONAF |
| Δθhr (hot-spot gradient at 100 MVA) | 26 K | 27 K | [V] ONAN, [C] ONAF |

**Fan controller (plant) [D]:** fans ON when top-oil ≥ 65 °C, OFF when ≤ 50 °C. RM's own example triggers cooling stage 2 at 65 °C top-oil. The edge frame reports `fan_cmd`, the commanded state. It does **not** report fan current, so a cooling degradation is detectable only through the thermal residual. That is the point of the virtual sensor.

**Residual (virtual-sensor check):** `r = θh,measured(fibre-optic) − θh,model`.

**Numbers that become unit tests** (twin parameters, ONAF, θa = 30 °C unless noted) [✓ calc]:

**Test conventions [revised 28 Nov, independent re-implementation]:** physics step dt = 60 s; every run starts from the steady state at its initial conditions; a **crossing time** is the end time of the first step at which θh ≥ threshold. **Independent cross-check:** `tools/verify_thermal.py` (pure-stdlib Python, written separately from the TS implementation) reproduces every value in this table. The §4.2 V and DP values and the §4.3 derate figures were also cross-checked independently (28 Nov). Run it with `python3 tools/verify_thermal.py`.

| Case | Expected |
|---|---|
| Steady K = 0.8 / 1.0 / 1.3 | θo 68.7 / 82.0 / 105.4 °C, θh 88.2 / 108.0 / 142.0 °C |
| Step 0.8 → 1.3 pu, 120 min | θh crosses 98 °C at 5 min, 110 at 12, 120 at 22. Ends at 138.1 °C (θo 98.1) |
| Normal Nov day (load profile §5, A3) [revised 28 Nov, independent re-implementation] | Peak θh: twin, fans always on **88.7 °C**; twin with the 65/50 °C fan controller **93.4 °C**; plant (measured, noise-free) with the controller **95.5 °C** → **zero thermal alarms** in all three |
| Overload 1.40 pu from 18:00 (A3 ambient) [revised 28 Nov, independent re-implementation] | 98 °C @ **12** min, 110 @ **19**, 120 @ **30**, 140 @ **146** min. Conditions: twin params, ONAF throughout, initial steady state at K(18:00) = 0.602 pu and θa = 21.95 °C, A3 ambient varying during the run, dt = 60 s. Tolerance ±1 min for 98/110/120; **±3 min for 140 °C**: the crossing is near-asymptotic and ill-conditioned (dt = 1 s gives 147.8 min) |
| Plant-vs-twin residual, healthy [revised 28 Nov, independent re-implementation] | ≤ 3.5 K steady across 40–150 MVA. **≤ 3.5 K throughout an 8 h 0.8→1.4 pu step (transient and steady)**, which keeps 2× margin to the 7 K `COOL.RESIDUAL` threshold |
| Fan failure at 85 MVA, 18 °C [revised 28 Nov, independent re-implementation] | Residual 7.1 K @ 15 min, 19.7 @ 60, 40.6 @ 240. Measured θh 121.5 °C @ 4 h. **Plant steady 127.0 °C** (twin ONAN model predicts 124.6) |

**Step-size invariance [revised 28 Nov, independent re-implementation]:** 1 h at dt = 1 s vs dt = 60 s agrees within 0.3 K on the documented cases above, and within 0.5 K across the operating envelope (load step 0–1.5 pu, θa −10…45 °C, either stage). Extreme 0 → 2.0 pu steps reach 0.63 K: explicit-Euler error grows with step size, but stays well below any alarm deadband (2 K).

### 4.2 Ageing, loss of life, remaining life, DP

```
V  = 2^((θh − 98)/6)                         [V] (non-upgraded Kraft, IEC)
L += V · dt_hours                            [V] equivalent ageing hours
LoL% = 100 · L / 180,000 h                   [C] normal life (IEEE benchmark)
RUL_nominal (years) = (180,000 − L) / 8,760  [D] "at V = 1"
DP_est = 1 / (1/1000 + k·L),  k = (1/200 − 1/1000)/180,000   [D] illustrative, Emsley-type kinetics
```

- **θh source:** the fibre-optic measurement when its quality is good. Otherwise the **model value acts as a virtual sensor**, and the KPI shows "(model)".
- Worked V [✓ calc]: 92 °C → 0.50, 98 → 1.0, 104 → 2.0, 110 → 4.0, **120 → 12.7** (not "~10"), 140 → 128.
- DP mapping [✓ calc]: 0 % → 1000, 20 % → 556, 28 % (boot) → ≈ 472, 50 % → 333, 100 % → 200. Labelled "illustrative" in the UI. DP is a lab measurement, and this mapping only connects your tutorial's DP 1000 → 200 framing to L.
- The KPI tile shows the **24 h equivalent ageing** ("3.1 h consumed in last 24 h"). A RUL extrapolated from November's low V would be meaningless (hundreds of years), so the nominal figure is shown instead.

### 4.3 Forecast and derate recommendation (load guide)

- **Time-to-limit:** run the twin's model forward 6 sim-hours holding the current load and the last hour's mean ambient. Report when θh first crosses 110 / 120 / 140 °C. 360 Euler steps per run, done every 15 sim-min or on load change > 0.05 pu.
- **Derate recommendation:** bisection for the largest S such that steady θh ≤ 110 °C at current ambient. When a cooling fault is suspected (residual alarm active), it assumes **ONAN oil parameters** (conservative). Example [✓ calc]: at 18 °C, 112.9 MVA normally vs **76.7 MVA (0.77 pu)** when cooling is suspect.

### 4.4 Dissolved gas analysis

**Simulation (plant) [D]:** per gas g, `dC/dt = b_g + f_g(θh) + F_g(t) − λ·(C − C_bg,g)`
- `C_bg` (ppm): H₂ 30, CH₄ 20, C₂H₆ 25, C₂H₄ 10, C₂H₂ 0.3, CO 300, CO₂ 3000. `λ = 1/60 day⁻¹` (free-breathing loss) [D].
- `f_g(θh)`: a small thermal term for CH₄/C₂H₆/C₂H₄/CO/CO₂, active when θh > 90 °C.
- `F_g(t)`: the scenario fault generation (§5).
- Measurement noise: ±3 % relative, plus a 0.1 ppm absolute floor for C₂H₂. [revised 28 Nov, see DECISIONS.md: read as ±2σ, so σ = 1.5 % of the value, C₂H₂ floor σ = 0.05 ppm (`sim.noise`)]

**Detection — level bands** (score 4/3/2/1) [V] arXiv 2504.15310:

| ppm | L1 | L2 | L3 | L4 |
|---|---|---|---|---|
| H₂ | < 80 | 80–200 | 200–320 | > 320 |
| CH₄ | < 90 | 90–150 | 150–210 | > 210 |
| C₂H₆ | < 90 | 90–170 | 170–250 | > 250 |
| C₂H₄ | < 50 | 50–100 | 100–150 | > 150 |
| C₂H₂ | < 1 | 1–2 | 2–3 | > 3 |

**Detection — rates [D]:** each gas's slope (ppm/day) is the **least-squares fit over the last 24 h** (≥ 12 samples [revised 28 Nov, OLS cold-start fix, see DECISIONS.md]), not the difference between consecutive samples. That way 3 % noise cannot trip a rate alarm. Rate limits (ppm/day): H₂ 10, CH₄ 8, C₂H₆ 8, C₂H₄ 5, CO 50. **C₂H₂ is special:** any rise ≥ 1 ppm between consecutive samples, or > 3 ppm absolute, is high priority.

**IEEE C57.104-2019-style status [C]** (the published Tables 1–4 weren't retrievable, so bands L1/L3 act as proxies for Tables 1/2):
- **Status 1:** all gases in L1 and no rate exceedance.
- **Status 2:** any gas above L1.
- **Status 3:** any gas above L3, or (above L1 **and** a rate exceedance), or any C₂H₂ rise.

**Duval Triangle 1 (IEC 60599 Annex) [V] percentages, [C] boundaries:**

```
s = CH4 + C2H4 + C2H2;  p_i = 100·C_i/s
PD  if pCH4 ≥ 98
T1  if pC2H2 < 4  and pC2H4 < 20
T2  if pC2H2 < 4  and pC2H4 < 50
T3  if pC2H2 < 15 and pC2H4 ≥ 50
D1  if pC2H2 ≥ 13 and pC2H4 < 23
D2  if pC2H2 ≥ 13 and pC2H4 < 40,  or  pC2H2 ≥ 29 and pC2H4 ≥ 40
DT  otherwise
Plot: x = pC2H4 + pCH4/2,  y = pCH4·√3/2   (C2H2 bottom-left, C2H4 bottom-right, CH4 top)
```

**Zone polygons** for drawing, as (CH₄, C₂H₄, C₂H₂) vertices. They live in `@twin/domain/duval.ts`, shared by the server and the UI:

| Zone | Vertices |
|---|---|
| PD | (98,2,0) (100,0,0) (98,0,2) |
| T1 | (98,0,2) (98,2,0) (80,20,0) (76,20,4) (96,0,4) |
| T2 | (80,20,0) (50,50,0) (46,50,4) (76,20,4) |
| T3 | (50,50,0) (0,100,0) (0,85,15) (35,50,15) |
| D1 | (87,0,13) (64,23,13) (0,23,77) (0,0,100) |
| D2 | (64,23,13) (47,40,13) (31,40,29) (0,71,29) (0,23,77) |
| DT | (96,0,4) (76,20,4) (46,50,4) (35,50,15) (0,85,15) (0,71,29) (31,40,29) (47,40,13) (87,0,13) |

The rule classifier and the polygons agreed on **200,000 / 200,000** random points [✓ calc]. This becomes a property test.

**Two gates, both deliberate:**
1. **Normal-threshold gate (IEC 60599 principle: interpret only abnormal DGA) [C/D].** Duval runs only when status ≥ 2, or a rate exceedance exists, **and** `s ≥ 10 ppm`. Without the gate, the healthy background (CH₄ 20, C₂H₄ 10, C₂H₂ 0.3) classifies as **T2** [✓ calc]. That is a false diagnosis, and it shows why the triangle has no normal zone.
2. **Incremental Duval [C/D].** Once detection opens an episode, classify the **increase since onset** (gases minus the 7-day median before onset). This stops the background masking an early T1. The UI shows the incremental point and its trajectory, and the cumulative point as a hollow marker.

**Paper involvement:** CO₂/CO < 3 together with rising CO → reason code `PAPER_INVOLVED` [C]. The ratio uses incremental values (gas minus the pre-onset baseline) while a DGA episode is open, and cumulative values otherwise. "Rising CO" = 24 h OLS slope of CO > 10 ppm/day (≥ 12 samples) [revised 28 Nov, see DECISIONS.md].

### 4.5 Partial discharge

- **Simulation [D]:** per-minute max apparent charge, log-normal with median 20 pC and σ = 0.4. Pulse rate ~5 pps. Occasional noise bursts.
- **Baseline:** median of the 1-h means over seeded days −30…−23, learned **inside the seed at t0−23 d** and set from then on, so the day −12 incident is evaluated [revised 28 Nov, see DECISIONS.md]. Before that the HI PD factor is "no data" (HI restricted). The baseline is **learned, not configured**: online PD can't be calibrated to absolute pC in the field, so alarming is trend-based.
- **Ratio:** `ρ = mean_1h(pd_max) / baseline`.
- **Rules [D]:** warning ρ ≥ 2 for 30 min. Alarm ρ ≥ 5 for 30 min (≈ 100 pC, consistent with RM's "PD > 100 pC" example).
- **Correlation:** a finding `PD_CONFIRMED_BY_H2` is raised when PD ≥ warning **and** the H₂ slope exceeds its rate limit.

### 4.6 Data quality (per channel)

| Check | Rule [D] | Effect |
|---|---|---|
| Range | Outside physical bounds (§6.2) | Reading rejected at validation, counter++ |
| Spike | \|θ − θref\| > 5 K × max(1, dtMin), θref = last non-spike sample; re-baseline after 5 consecutive spikes [revised 28 Nov, see DECISIONS.md] | Quality bit `SPIKE`. Value not used for alarms |
| Stuck | Zero variance over ≥ 30 consecutive samples **and** load changed > 0.1 pu over that run | `STUCK` → sensor-fault alarm (slate) |
| Stale | No applied frame for > max(3 × period_sim, (2 s + 2 s) × speed) | Comms alarm (slate). HI → **restricted** |
| Unscored [revised 28 Nov, see DECISIONS.md] | Late row (§7.2): never passed through the stateful spike/stuck detectors | Quality bit `UNSCORED` (4). Not "good" |

Edge thresholds: 4 s at ×1, 240 s at ×60, 4 h at ×3600, so a 20-min outage goes stale only at ×60 or below (outage demos and tests run at ×60). The stale threshold is floored by **wall-clock transport latency scaled by speed**. Otherwise at ×3600 the 2 s reorder window (= 2 sim-hours) would make every device look stale. Time acceleration interacts with network tolerances, and this is a good interview point.

### 4.7 Health index

**Factors and scoring** (HIF 0 = worst … 4 = best). Weights are **[D] illustrative, not utility-calibrated**:

| Factor | Weight | 4 | 3 | 2 | 1 | 0 |
|---|---|---|---|---|---|---|
| DGA | 10 | Status 1 | Status 2 | Status 3 | Status 3 + Duval T3/D1/DT | Duval D2 + Status 3, or C₂H₂ > L4 and rising |
| Thermal (max θh, 24 h) | 8 | ≤ 98 | ≤ 110 | ≤ 120 | ≤ 140 | > 140 °C |
| Partial discharge (ρ) | 8 | < 1.5 | < 2 | < 5 | < 10 | ≥ 10 |
| Insulation life consumed | 6 | < 25 % | < 50 % | < 75 % | < 100 % | ≥ 100 % |
| Load history (% of 7 d > 1.0 pu) | 4 | 0 | < 5 | < 15 | < 30 | ≥ 30 % |

```
HI_raw = 100 · Σ(w_j · s_j) / Σ(4 · w_j)                    [C] Jahromi-style
HI     = min(HI_raw, 30)  if any s_j = 0                     [D] worst-case cap (CIGRE TB 761: weighting "can hide critical failure modes")
restricted = any input stale or quality-bad                  [V] CIGRE TB 858 "restricted"
```

[revised 28 Nov, see DECISIONS.md] A factor with no data ever is left out of both sums (and sets `restricted`); the cap applies to the known factors. HI is rounded to 1 decimal **before** the band is taken. "C₂H₂ > L4 and rising" = 24 h OLS slope > `dga.c2h2RisingPpmPerDay` (0.25). `COOL.RESIDUAL`, `THERM.TO`, `COMMS.*` and `SENSOR.*` don't change the score: a residual alarm changes the thermal finding's cause to `COOLING_DEGRADED`, `PD_CONFIRMED_BY_H2` adds evidence and cause `DIELECTRIC_ACTIVITY` to the PD finding, and comms/sensor alarms set `restricted`.

- **Boot value:** all 4s except life (28 % → 3). HI = 100·138/144 = **95.8 → "Very Good"** [✓ calc].
- **Bands [C], low confidence:**

| Band | HI | Colour |
|---|---|---|
| Very Good | 85–100 | green |
| Good | 70–85 | green |
| Fair | 50–70 | amber |
| Poor | 30–50 | red |
| Very Poor | < 30 | red |

- **Monotonicity invariant (property test):** worsening any single input never raises HI.

**Explainability, following RM ADX's format:** each HI snapshot carries:
- `principalFinding`: the factor with the largest weighted deficit `w·(4 − s)`. Ties go to the lower score.
- `findings[]`: every factor with s < 4, each with codes:

| Field | Example |
|---|---|
| `diagnostic` | `DGA.T2`, `THERM.HS_HIGH`, `PD.ELEVATED`, `COOL.RESIDUAL` |
| `cause` | `THERMAL_FAULT_300_700C`, `OVERLOAD`, `COOLING_DEGRADED`, `DIELECTRIC_ACTIVITY`, `PAPER_INVOLVED` |
| `failureAtRisk` | `WINDING_INSULATION`, `CORE_OR_CONNECTIONS`, `MAJOR_INSULATION` |
| `remedial` | `CONFIRM_LAB_DGA`, `INCREASE_DGA_RATE`, `REDUCE_LOAD`, `INSPECT_COOLING`, `PLAN_OUTAGE` |
| `recoveryClass` | `surveillance` \| `slowing` \| `restorative` \| `replacement` |
| `standardRef` | `{ id: "IEC 60599", clause: "Annex (Duval T1)", confidence: "check" }` |
| `evidence` | `["C2H4 +6.1 ppm/day (24 h OLS)", "Duval T2 (incremental: 58/39/3 %)"]` |

Example rendering: **`HI 46 · Poor · Principal: DGA.T2 — thermal fault 300–700 °C developing; C₂H₄ +6.1 ppm/day; recommend lab DGA confirmation + increase sampling (slowing)`**.

### 4.8 Alarm engine (ISA-18.2-style)

```mermaid
stateDiagram-v2
  [*] --> NORMAL
  NORMAL --> ACTIVE_UNACK: RAISE (condition true ≥ on-delay)
  ACTIVE_UNACK --> ACTIVE_ACK: ACK (operator)
  ACTIVE_UNACK --> RTN_UNACK: RTN (value < setpoint − deadband ≥ off-delay)
  ACTIVE_ACK --> NORMAL: CLEAR
  RTN_UNACK --> NORMAL: ACK_RTN (operator ack)
  RTN_UNACK --> ACTIVE_UNACK: REACTIVATE (condition returns before ack, count++)
  ACTIVE_ACK --> ACTIVE_UNACK: ESCALATE
  ACTIVE_UNACK --> ACTIVE_UNACK: ESCALATE / DEESCALATE
  ACTIVE_ACK --> ACTIVE_ACK: DEESCALATE (ack state unchanged)
```

**Timing convention [revised 28 Nov, see DECISIONS.md]:** the on-timer starts at the first true sample's timestamp, any false sample resets it, and the alarm fires at the first sample with `ts − tFirstTrue ≥ delay` (min delays in sim time; sample delays count that rule's own samples). The off-timer works the same way on `value < setpoint − deadband` (abs: `sp − amount`; rel: `sp·(1 − amount/100)`, strict). A gap longer than the stream's stale threshold (§4.6), a `null` value or a quality-flagged input resets the timers; active instances hold. Ladders may skip levels, and de-escalation goes straight to the highest rung still held without changing the ack state. `info` is an ISA alert and is excluded from the alarm-rate budget below.

- **Deduplication:** one instance per (asset, ruleId), enforced by a partial unique index. Repeats increment `count` and update `peak_value`. Escalation (e.g. warning → alarm) **re-arms unacknowledged**. De-escalation happens only after value < lower setpoint − deadband for the off-delay.
- Rules are evaluated **only on applied (in-order) data**. Buffered backfill can raise alarms flagged `retrospective: true` (shown, not "fresh"). Late frames never raise alarms (§7).

**Severity** (maps to UI colour, §9):

| Severity | Colour | Meaning |
|---|---|---|
| `info` | neutral | ISA "alert", no operator action |
| `warning` | amber | |
| `alarm` | red | |
| `critical` | red, filled | |
| `sensor` | slate | Data-quality or comms |

**Rule catalogue (`config/tx-01.json`)** — setpoints with sources, all with on/off delays in sim time:

| ruleId | Condition | Severity ladder | Deadband / on / off | Source |
|---|---|---|---|---|
| `THERM.HS` | θh (FO, else model) | info > 98 · warning > 110 · alarm > 120 · critical > 140 °C | 2 K / 5 min / 5 min | IEC 60076-7 [C] (98 ref, 120 normal cyclic, 140 emergency) |
| `THERM.TO` | θo | warning > 95 · alarm > 105 · critical > 115 °C | 2 K / 5 / 5 | IEC 60076-7 [C] |
| `LOAD.OVER` | K | info > 1.0 · alarm > 1.3 pu | 0.03 / 5 / 5 | [D] |
| `COOL.RESIDUAL` | r > 7 K | alarm | 2 K / **30 min** / 15 | [D]. Healthy r ≤ 3.5 K [✓ calc] |
| `DGA.STATUS` | status | warning = 2 · alarm = 3 | — / 1 sample / **6 samples** [revised 28 Nov, see DECISIONS.md] | IEEE C57.104-2019 logic [C] |
| `DGA.RATE.<gas>` | OLS slope > limit | warning | 10 % / 2 samples / 3 | [D] |
| `DGA.C2H2` | Δ ≥ 1 ppm or > 3 ppm | critical | — / 1 sample / 6 | IEEE C57.104 emphasis [C]. RM rate alert |
| `PD.LEVEL` | ρ | warning ≥ 2 · alarm ≥ 5 | 0.3 / 30 / 30 | [D]. RM "PD > 100 pC" |
| `COMMS.STALE.<device>` | §4.6 | sensor | — | GE Perception-style comms alarm |
| `SENSOR.<channel>` | stuck / spike | sensor | — / 3 samples / 10 | [D] |

**Explanation object** (stored on every alarm, rendered in the table):

```ts
interface AlarmExplanation {
  summary: string;           // "Hot-spot 123.4 °C exceeds 120 °C alarm limit"
  value: number; unit: string; setpoint: number; deadbandAbs: number;
  standardRef: { id: string; clause?: string; confidence: 'verified'|'check'|'design' };
  evidence: { label: string; value: string }[];   // V = 16.0×, load 1.32 pu for 34 min, residual 2.1 K
  codes: { diagnostic: string; cause: string; failureAtRisk: string; remedial: string; recoveryClass: RecoveryClass };
  recommendation?: { text: string; action?: { type: 'DERATE'; targetPu: number } | { type: 'FANS_FORCE_ON' } };
}
```

**Alarm-rate target** (ISA-18.2 benchmarks, Emerson): normal operation → **0 alarms** (info alerts are reported separately: "0 alarms, n info alerts"). Each scenario → ≤ 6 alarms (raises + escalations of warning severity and above), none chattering. This is asserted in tests [revised 28 Nov, see DECISIONS.md].

---

## 5. Simulator, fault scenarios, chaos

**Load [D]:** `K(h) = 0.4 + 0.3·exp(−((h−8)/1.5)²) + 0.55·exp(−((h−20)/2)²)`, ×0.85 at weekends, plus AR(1) noise (φ = 0.95, σ = 3 %). **Ambient [D]:** A3. **Sensor noise:** temperatures σ = 0.3 °C, FO hot spot σ = 0.5 °C.

**Golden rule:** a fault changes *physics or the sensor layer*, never a displayed output.

| Scenario (preset) | Plant change | Severity slider | Expected twin response |
|---|---|---|---|
| `OVERLOAD` | Load override K = 1.2–1.5 pu for 2–6 h | K, duration | `THERM.HS` info → alarm in ~30 min (§4.1, plus the 5-min on-delay → alarm at ~35 min) [✓ calc] [revised 28 Nov, independent re-implementation], `LOAD.OVER`, V ≫ 1, LoL step, derate recommendation |
| `COOLING_DEGRADATION` | Forced-air effect lost 50–100 %: S_stage,ONAF → 100 − 40·sev MVA, τo blends to ONAN. `fan_cmd` still reads ON | sev 0.5–1.0 | `COOL.RESIDUAL` alarm ~45 min after onset at 85 MVA (residual > 7 K at 15 min + 30 min on-delay) [✓ calc]. Then `THERM.TO`/`THERM.HS`. Recommendation "derate to 0.77 pu" |
| `THERMAL_FAULT` | Gas generation in stages: stage 1 ratio CH₄:C₂H₄:C₂H₂ = 85:13:2 → stage 2 60:38:2 → stage 3 25:72:3 (each verified in-zone [✓ calc]). Stage timing: stage 1 = 1.0 d, stage 2 = 0.75 d, stage 3 until cleared. Optional CO rise (paper) [revised 28 Nov, see DECISIONS.md] | rate: 15–20 ppm/day (default 20) [revised 28 Nov, see DECISIONS.md] | `DGA.RATE.*` → `DGA.STATUS` 2 → 3. Incremental Duval **T1 → T2 → T3**, T2 at day **1.42**, T3 at day **3.79** (noise-free, first hourly sample after the analytic crossings at h 33.2 and 90.5) [revised 28 Nov, see DECISIONS.md]. HI Very Good → Poor with codes |
| `ARCING` | Over 6 h: C₂H₂ +10–50 ppm, H₂ +50–200, ratio 15:30:55 (D2 [✓ calc]) | magnitude | `DGA.C2H2` critical and Status 3 at the first sample after onset (detection). Gated Duval **D2 at the second sample (+2 h)**, because of the 2-sample gate on-delay (diagnosis follows, IEC 60599). DGA factor = 0 → **HI capped ≤ 30** (Very Poor) by +2 h [revised 28 Nov, see DECISIONS.md] |
| `PD_ACTIVITY` | PD median ×2–10, pulse rate ×5, H₂ +1–5 ppm/day | multiplier | `PD.LEVEL` warn → alarm. `PD_CONFIRMED_BY_H2`. Duval **PD** once increments accumulate |
| `SENSOR_STUCK` | FO hot-spot channel frozen at its last value | — | `SENSOR.hotspot_fo` (slate). Ageing falls back to the model. HI restricted. **No** asset alarm |

**Chaos transport** (applies to edge and DGA frames):

| Knob | Default when enabled | Demonstrates |
|---|---|---|
| `dupRate` | 0.05 | Idempotent writes (counter `duplicates`) |
| `reorderRate` | 0.05, delay 1 tick | Reorder buffer applies in order (counter `reordered`) |
| `lateRate` | 0.01, delay 3–5 ticks | Late path: stored + flagged, no alarm (counter `late`) |
| `outage` | one-shot N sim-min (default 20) | `COMMS.STALE`, HI restricted. Then buffered flush → history backfilled, retrospective alarms |

**Return path (ControlAdapter):** `FANS_FORCE_ON` (overrides the fan controller), `DERATE {targetPu}` (caps plant load, e.g. "transfer load to parallel unit"), `CLEAR`. Logged in `control_actions`.

---

## 6. Data contracts

### 6.1 Ingest messages (`@twin/domain/types.ts`)

```ts
type EpochMs = number; // simulated time

interface EdgeFrame {
  v: 1; kind: 'edge';
  assetId: 'TX-01'; deviceId: 'edge-1';
  seq: number;              // monotonic per device; ordering authority
  eventTs: EpochMs;         // sampling time at the edge (sim clock)
  buffered?: boolean;       // true when flushed after an outage
  ch: {
    ambient_c: number; load_pu: number; top_oil_c: number;
    hotspot_fo_c: number;   // fibre-optic measured hot spot
    fan_cmd: 0 | 1;
    pd_max_pc: number; pd_rate_pps: number;
  };
}

interface DgaFrame {
  v: 1; kind: 'dga';
  assetId: 'TX-01'; deviceId: 'dga-1';
  seq: number; eventTs: EpochMs; buffered?: boolean;
  ppm: { h2: number; ch4: number; c2h6: number; c2h4: number; c2h2: number; co: number; co2: number };
}
```

### 6.2 Validation bounds (zod) [D]

| Field | Bounds | On violation |
|---|---|---|
| `ambient_c` | −40 … 60 | Reject frame (400 / counter `rejected`) |
| `load_pu` | 0 … 2.0 | Reject |
| `top_oil_c`, `hotspot_fo_c` | −40 … 200 | Reject |
| `pd_max_pc` | 0 … 100,000 | Reject |
| gases | 0 … 100,000 (CO₂ ≤ 50,000) | Reject |
| `eventTs` | ≤ simNow + 5 s (no future data) | Reject |
| Schema/type error | — | Reject |

### 6.3 SQLite schema

```sql
PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;

CREATE TABLE assets (id TEXT PRIMARY KEY, name TEXT NOT NULL, config_json TEXT NOT NULL);

-- raw edge telemetry + derived twin values (denormalised for charting)
CREATE TABLE telemetry (
  asset_id TEXT NOT NULL, ts INTEGER NOT NULL,             -- event time (sim ms)
  device_id TEXT NOT NULL, seq INTEGER NOT NULL,
  ambient_c REAL, load_pu REAL, top_oil_c REAL, hotspot_fo_c REAL, fan_cmd INTEGER,
  pd_max_pc REAL, pd_rate_pps REAL,
  hotspot_model_c REAL, top_oil_model_c REAL, residual_k REAL,   -- NULL for late frames
  ageing_v REAL, lol_h REAL,
  quality INTEGER NOT NULL DEFAULT 0,       -- bitmask: SPIKE 1|STUCK 2|UNSCORED 4 (late rows) [revised 28 Nov]
  arrival TEXT NOT NULL DEFAULT 'in_order', -- in_order | buffered | late
  ingested_wall INTEGER NOT NULL,
  PRIMARY KEY (asset_id, ts)
) WITHOUT ROWID;                            -- clustered by time → fast range scans
CREATE UNIQUE INDEX ux_telemetry_seq ON telemetry(device_id, seq);   -- idempotency key

CREATE TABLE telemetry_15m (                -- rollup; merged incrementally
  asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, n INTEGER NOT NULL,
  n_model INTEGER NOT NULL,                 -- rows with model columns (late rows excluded) [revised 28 Nov]
  load_avg REAL, load_max REAL, ambient_avg REAL,
  top_oil_avg REAL, top_oil_max REAL,
  hs_fo_avg REAL, hs_fo_min REAL, hs_fo_max REAL,
  hs_model_avg REAL, hs_model_max REAL, residual_max REAL,
  pd_max REAL, pd_rate_avg REAL, ageing_v_avg REAL, lol_h_end REAL,
  PRIMARY KEY (asset_id, bucket_ts)
) WITHOUT ROWID;

CREATE TABLE dga_samples (
  asset_id TEXT NOT NULL, ts INTEGER NOT NULL, device_id TEXT NOT NULL, seq INTEGER NOT NULL,
  h2 REAL, ch4 REAL, c2h6 REAL, c2h4 REAL, c2h2 REAL, co REAL, co2 REAL,
  tdcg REAL, status INTEGER, gated INTEGER NOT NULL,      -- 1 if Duval was evaluated
  duval_zone TEXT, duval_cum_json TEXT, duval_inc_json TEXT, co2_co REAL,
  rates_json TEXT, arrival TEXT NOT NULL DEFAULT 'in_order',
  PRIMARY KEY (asset_id, ts)
) WITHOUT ROWID;
CREATE UNIQUE INDEX ux_dga_seq ON dga_samples(device_id, seq);

CREATE TABLE health_snapshots (
  asset_id TEXT NOT NULL, ts INTEGER NOT NULL,
  hi REAL NOT NULL, band TEXT NOT NULL, restricted INTEGER NOT NULL,
  principal_json TEXT NOT NULL, factors_json TEXT NOT NULL, findings_json TEXT NOT NULL,
  PRIMARY KEY (asset_id, ts)
) WITHOUT ROWID;

CREATE TABLE alarms (
  id INTEGER PRIMARY KEY, asset_id TEXT NOT NULL, rule_id TEXT NOT NULL,
  state TEXT NOT NULL,                      -- NORMAL|ACTIVE_UNACK|ACTIVE_ACK|RTN_UNACK
  severity TEXT NOT NULL, raised_at INTEGER NOT NULL, acked_at INTEGER, acked_by TEXT,
  cleared_at INTEGER, peak_value REAL, last_value REAL, count INTEGER NOT NULL DEFAULT 1,
  retrospective INTEGER NOT NULL DEFAULT 0, explanation_json TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_alarm_open ON alarms(asset_id, rule_id) WHERE state <> 'NORMAL';
CREATE INDEX ix_alarm_time ON alarms(asset_id, raised_at);

CREATE TABLE alarm_events (                 -- audit trail of every transition
  id INTEGER PRIMARY KEY, alarm_id INTEGER NOT NULL REFERENCES alarms(id),
  ts INTEGER NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
  severity TEXT NOT NULL, value REAL, actor TEXT NOT NULL   -- 'engine' | 'operator' | 'seed' [revised 28 Nov]
);

CREATE TABLE ingest_watermark (             -- seed watermark: every seq ≤ seq is stored [revised 28 Nov]
  device_id TEXT PRIMARY KEY, seq INTEGER NOT NULL
);

CREATE TABLE scenario_events (
  id INTEGER PRIMARY KEY, asset_id TEXT NOT NULL, type TEXT NOT NULL,
  ts_start INTEGER NOT NULL, ts_end INTEGER, params_json TEXT NOT NULL, source TEXT NOT NULL -- 'seed'|'user'
);

CREATE TABLE control_actions (
  id INTEGER PRIMARY KEY, asset_id TEXT NOT NULL, ts INTEGER NOT NULL,
  type TEXT NOT NULL, params_json TEXT, issued_by TEXT NOT NULL      -- 'operator'
);
```

**Write path per frame** (inside the tick transaction):
0. [revised 28 Nov] If `seq ≤ ingest_watermark(device)`, it is a duplicate: no DB write.
1. `INSERT … ON CONFLICT DO NOTHING`.
2. If `changes() = 1`, merge into the `telemetry_15m` bucket: `avg' = (avg·n + x)/(n+1)`, `min`/`max`, `n+1`. [revised 28 Nov] Measured columns use `n`. Model-derived columns (`hs_model_*`, `residual_max`, `ageing_v_avg`, `lol_h_end`) use `n_model` and skip NULLs, so late rows never bias them. One pure merge function serves the live path and the seed's in-memory rollup.

Because the rollup only advances when the raw insert actually happened, **replaying the same frame is a no-op end to end**.

### 6.4 REST API (`/api/v1`, JSON, sim-time epoch ms)

| Method & path | Purpose | Notes |
|---|---|---|
| `GET /healthz` | Liveness for Render | `{ ok, simTs, speed, seedMs, uptimeS }` |
| `GET /asset` | Nameplate, config, rule catalogue, standard refs | Drives labels and threshold lines. [revised 28 Nov] Also `sources: { [configPath]: 'verified'\|'check'\|'design' }` (the src tags `loadConfig` strips) for the UI's `Check` tags, and `t0` |
| `GET /state` | Current snapshot (same shape as the SSE `snapshot` event) | Used on load and resync. [revised 28 Nov] Built by the same function as `snapshot` (tested equal); also carries `forecast`, `pd` and `ageing.eq24h_h` (§6.5) |
| `GET /telemetry?from&to&channels=a,b&maxPoints=1500` | History | Server picks bucket ∈ {1 s, 5 s, 1 m, 5 m, 15 m, 1 h, 4 h} ≥ range/maxPoints. Buckets ≥ 15 m read `telemetry_15m`. [revised 28 Nov] Any range with `from` before the raw horizon (the fixed sim time t0−24 h) uses buckets ≥ 15 m. `min`/`max` are `null` where the rollup has no such column. Returns `{bucketMs, points:[{t, ch:{avg,min,max}}]}` |
| `GET /dga?from&to` | DGA samples incl. Duval cumulative/incremental points | [revised 28 Nov] One DGA shape everywhere (this, `/playback/state`, SSE `dga`, `lastDga`): `{ ts, seq, ppm, tdcg, status, gated, zone, duvalCumulative, duvalIncremental, co2co, rates, arrival, episode, duvalUngatedZone }`. `episode` is not persisted (null here) |
| `GET /health-index?from&to` | HI snapshots | |
| `GET /alarms?state=active\|all&from&to` | Alarm instances + explanation | Sorted: unack → severity → time. [revised 28 Nov] `active` = `state <> 'NORMAL'` (open instances, incl. RTN_UNACK) |
| `POST /alarms/:id/ack` | `{ by?: string }` → 200 / 409 if already acked or not ackable (closed) / 404 | A 409 changes nothing, so retrying an ack is safe [revised 28 Nov, see DECISIONS.md] |
| `GET /events?from&to` | Timeline markers: alarm transitions + scenarios + actions | For the playback scrubber |
| `GET /playback/state?at=ts` | Reconstructed snapshot at `ts` | Nearest telemetry ≤ ts, latest HI ≤ ts, latest DGA ≤ ts, alarms active at ts (from `alarm_events`). [revised 28 Nov] An alarm is active at ts when its last `alarm_events` row ≤ ts is not NORMAL. Before the raw horizon, "telemetry" is the last complete 15-min rollup bucket ending ≤ ts (so nothing after ts leaks in), flagged `resolution: '15m'` (AI choice, for review). [revised 28 Nov, P7] "Latest" is by `(ts, id)`, not by id (retrospective flush events carry past sim timestamps). Each alarm is `{ id, ruleId, state, severity, raisedAt, retrospective, value }` (`value` = the latest event's value ≤ ts) with **no explanation**: the stored explanation is the latest one and would leak later values. Telemetry also carries `fan_cmd` (raw rows only; null in rollups) |
| `POST /sim/clock` | `{ speed?: 1\|60\|600\|3600, paused?: boolean }` | |
| `POST /sim/scenarios` | `{ type, severity, durationMin? }` → `{ id }` | 409 if the same type is already active |
| `DELETE /sim/scenarios/:id` | Clear a fault | |
| `GET /sim/chaos` | Current `{ settings, outage }` | [revised 28 Nov, P7] Same shape as the POST response, so the drawer shows the real settings after a page reload |
| `POST /sim/chaos` | `{ enabled, dupRate?, reorderRate?, lateRate?, outageMin? }` | |
| `POST /control/actions` | `{ type: 'FANS_FORCE_ON'\|'DERATE'\|'CLEAR', targetPu? }` | The return path |
| `GET /stats/ingest` | `{ accepted, duplicates, reordered, late, buffered, rejected, gaps }` | Shown in the drawer |

**Error shape:** `{ error: { code: 'VALIDATION'|'NOT_FOUND'|'CONFLICT', message, details? } }`.

### 6.5 SSE stream: `GET /api/v1/stream`

- `Content-Type: text/event-stream`. Each event has a monotonically increasing `id`. Heartbeat comment `: hb` every 15 s.
- [revised 28 Nov, see DECISIONS.md] Ids are numeric and the counter starts at the **boot wall time in ms**, so an id from an earlier process is always below the new ring's minimum and gets `resync`. Seed events never enter the ring. The `snapshot` carries the latest ring id but is not itself stored in the ring; a replay (`Last-Event-ID` / `?since=`) sends only the missed events (AI choice, for review).
- **Replay:** the server keeps a ring buffer of the last **600 events**. On reconnect with `Last-Event-ID`:
  - If the id is still buffered, the server replays everything after it.
  - Otherwise it sends `resync`, and the client refetches `GET /state` plus visible history.
  - Browsers send `Last-Event-ID` automatically only on their *own* reconnects. After a manual reconnect, e.g. the client's watchdog/backoff reopen or a page reload, the client passes `?since=<id>`, which the server treats identically. [revised 28 Nov, P7] Playback does not reconnect: the stream stays open underneath (§9.5), so Return to Live only switches the view.

| `event:` | When | Payload (abridged) |
|---|---|---|
| `snapshot` | On connect | `{ simTs, speed, paused, latest, model, ageing, forecast, pd, hi, activeAlarms[], lastDga, scenarios[], stats }` [revised 28 Nov] = `GET /state` |
| `tick` | 1 Hz | `{ simTs, speed, latest:{…ch}, span:{hs_fo:{min,max}, load:{min,max}}, model:{hotspot_c, top_oil_c, residual_k}, ageing:{v, lol_h, lolPct, dp, eq24h_h}, forecast?:{to110Min?, to120Min?}, hiLite:{hi, band, restricted} }`. [revised 28 Nov] Also `paused`, `forecast.to140Min`, and `pd:{rho, baselinePc, mean1hPc, confirmedByH2}` (mean1hPc = ρ·baseline). `eq24h_h` = lol_h now − lol_h at (latest 15-min grid point − 24 h): the reference lookup is cached per grid interval, the subtraction is live; null without history. Ticks keep coming at 1 Hz while paused |
| `alarm` | Any state change | Full alarm instance incl. explanation |
| `health` | Every 15 sim-min, or when band or `restricted` changes [revised 28 Nov] (persisted as a snapshot too, so history and the gauge agree) | Full HI snapshot |
| `dga` | New DGA sample applied | Sample + status + Duval. [revised 28 Nov] Same shape as a `GET /dga` row (§6.4) |
| `scenario` / `action` | Start/stop, or control action | |
| `clock` | Speed or pause change | |
| `resync` | Replay gap too large | `{}` |

---

## 7. Ingestion correctness: late, duplicate, out-of-order

This is a direct answer to JD screening question 3.

### 7.1 Principles

1. **Event time, not arrival time.** Data is placed by `eventTs` and ordered by per-device `seq`, which is robust to device clock skew.
2. **Idempotency at the storage layer.** The unique `(device_id, seq)` and the primary key `(asset_id, ts)` make every write `ON CONFLICT DO NOTHING`. At-least-once delivery + an idempotent sink = effectively-once.
3. **Separate "history truth" from "live state."** History accepts everything valid, in any order. The live model (an ODE integrated forward) and the alarm engine only consume a **monotonic** stream per device.

### 7.2 Pipeline and classification

| Arrival | Detected by | Stored? | Applied to live model / alarms? | Counter |
|---|---|---|---|---|
| Duplicate | seq ≤ seed watermark, seq already in reorder buffer, or DB conflict [revised 28 Nov] | No (no-op) | No | `duplicates` |
| Small reorder (gap filled within 2 s wall) | seq > lastApplied, buffered until contiguous | Yes | **Yes, in seq order** | `reordered` |
| Gap timeout (missing seq after 2 s, timed from the oldest held frame's arrival) | — | — | Skip the gap and continue. [revised 28 Nov] Across a gap > `maxStepSec` the model runs ⌈gap / maxStepSec⌉ substeps holding the **previous** frame's inputs, with the new frame's inputs on the final substep only; ageing integrates over the same substeps, the held ones at the held last good FO hot spot (model θh if that frame's FO quality was bad) [D, AI choice, for review] | `gaps` |
| Late (seq ≤ lastApplied) | Classifier | Yes, `arrival='late'`, model columns NULL, quality bit `UNSCORED` [revised 28 Nov]. Rollup merged (measured columns only; `n_model` unchanged). Late DGA rows: raw ppm only, derived columns and `status` NULL, `gated = 0` | **No.** State already moved on. Never raises alarms | `late` |
| Buffered flush after outage (`buffered:true`, seq > lastApplied) | Flag | Yes, `arrival='buffered'` | Yes, in order. Alarms raised get `retrospective=1` | `buffered` |

**Reorder buffer — contiguous release:**
- A frame with `seq = lastApplied + 1` is applied **immediately**, then any contiguous successors drain.
- Frames only wait when there is a gap, for at most 2 s wall. So the normal path adds **zero latency**.

```mermaid
sequenceDiagram
  participant E as edge-1
  participant I as Ingest
  participant R as Reorder buffer
  participant C as Twin core
  participant D as SQLite
  E->>I: seq 101
  I->>R: 101 (lastApplied=100) → contiguous
  R->>C: apply 101
  R->>D: upsert 101
  E->>I: seq 103 (102 delayed)
  I->>R: hold 103 (gap)
  E->>I: seq 102
  R->>C: apply 102, 103 in order
  R->>D: upsert 102, 103
  E->>I: seq 102 (duplicate)
  I-->>I: dropped, duplicates++
  E->>I: seq 95 (late)
  I->>D: upsert 95 arrival=late (model cols NULL)
  Note over C: live state untouched
```

### 7.3 How this scales to "thousands of devices" (README / interview)

Same semantics, different plumbing:
- MQTT/Kafka with at-least-once delivery, **partitioned by device ID** so per-device order is local.
- One reorder buffer per partition.
- A TimescaleDB hypertable with `UNIQUE (device_id, seq)` and `ON CONFLICT DO NOTHING`.
- Continuous aggregates with a refresh window wider than the expected lateness, so late rows are re-aggregated automatically.
- Watermarks per partition. The slowest partition bounds global aggregates, and this trade-off is made explicit.

The MVP implements the single-partition case of exactly this design.

---

## 8. Failure modes

| Failure | Detection | Behaviour | Recovery |
|---|---|---|---|
| Render spins down or restarts | [revised 29 Nov] Cold start **43.8 s** measured on Render free (first request after 16 min idle → `/healthz` 200; Render shows its loading page meanwhile). Boot seed on Render: `seedMs` 15,506–18,482 (three boots). An open SSE stream does not keep the service awake (Render cut it at 15 min idle). Docker `--cpus=0.1 --memory=512m` emulation is pessimistic: 98–119 s to `/healthz` 200, `seed_ms` 80–99 s. The port opens only after the seed | Deterministic re-seed. Acks, user scenarios and actions lost | README note + demo video |
| SSE connection drops | `EventSource` `onerror` | UI shows **"Reconnecting…"** (slate) and freezes the live timestamp, so values are never shown as live when they aren't | Auto-reconnect with `Last-Event-ID` → replay or `resync` |
| Browser tab hidden (timers throttled) | `visibilitychange` | — | On visible: `GET /state` + refetch the visible range |
| Tick overrun (> 1 s of work) | Loop timer | Skip catch-up beyond 1 tick. Sim clock doesn't jump. `tick_overruns++` | Logged in `/healthz` |
| DB write error | Exception in the transaction | Live state continues. `/healthz.persistOk=false`. UI banner | Retry next tick |
| Device silent | Stale rule | `COMMS.STALE` (slate). HI restricted | Auto-clears on data |
| Probe stuck or spiking | Quality rules | Sensor alarm. Ageing switches to the model hot spot | Clears when the signal varies again |
| Malformed or out-of-bounds frame | zod | Rejected and counted. Never reaches the model | — |
| NaN in model inputs | Guard | Hold the previous model state, set quality bit, log | — |
| Unbounded memory | — | Ring buffers capped: SSE 600 events, live chart 3,600 points, reorder buffer 600 frames/device | — |

---

## 9. UI/UX design system (ISA-101-inspired industrial HMI)

### 9.1 Principles

1. **Colour by exception.** ISA-101 practice puts the screen in neutral greys and reserves colour for alarms and abnormal states. When everything is normal the screen should look calm, almost boring, so the one red element is found in under 2 s.
2. **Data → information.** Every value has a unit, a limit reference and, where useful, a normal-range indicator. Raw numbers are never shown alone.
3. **Live vs historical must be unmistakable.** A persistent playback banner, a different top-bar treatment and frozen timestamps.
4. **No decoration.** No gradients, glows, glassmorphism, 3D or animation. The only motion allowed: chart updates and a 1 Hz live-dot pulse.
5. **Honest numbers.** Values derived from a fallback (model instead of fibre-optic, a "Check" standard value) say so via a small tag.

### 9.2 Design tokens (`apps/web/src/styles/tokens.css`)

```css
:root {
  /* canvas & surfaces */
  --bg-canvas: #F8FAFC;   --bg-surface: #FFFFFF;   --bg-subtle: #F1F5F9;
  --border: #E2E8F0;      --border-strong: #CBD5E1;
  /* text */
  --text-primary: #0F172A; --text-secondary: #1E293B; --text-muted: #475569;
  /* interactive (controls only, never status) */
  --action: #2563EB; --action-hover: #1D4ED8; --focus-ring: #93C5FD;
  /* status: saturated (indicators, bars, borders, gauge arcs, icons) */
  --ok: #16A34A; --warn: #D97706; --crit: #DC2626; --offline: #64748B;
  /* status: text-on-tint pairs (badges, banners) */
  --ok-bg: #F0FDF4;   --ok-fg: #15803D;
  --warn-bg: #FFFBEB; --warn-fg: #B45309;
  --crit-bg: #FEF2F2; --crit-fg: #B91C1C;
  --off-bg: #F1F5F9;  --off-fg: #475569;
  /* playback */
  --playback-bg: #FDE68A; --playback-fg: #0F172A;
  /* spacing & shape */
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-6: 24px;
  --radius: 6px; --shadow: none;
}
```

**Accessibility finding that changes your palette's usage, not the palette** [✓ calc, WCAG 2.1]:

| Pair | Ratio | Verdict |
|---|---|---|
| `#16A34A` text on white | 3.30 | Fails AA for body text (needs 4.5) |
| `#D97706` text on white | 3.19 | Fails AA for body text |
| `#DC2626` on white | 4.83 | Passes |
| `#64748B` on white | 4.76 | Passes |
| `#2563EB` on white | 5.17 | Passes |
| `#15803D` on `#F0FDF4` | 4.79 | Passes |
| `#B45309` on `#FFFBEB` | 4.84 | Passes |
| `#B91C1C` on `#FEF2F2` | 5.91 | Passes |
| `#475569` on `#F1F5F9` | 6.92 | Passes |
| `#0F172A` on `#FDE68A` (playback banner) | 14.33 | Passes |

**Rule:** the saturated status colours are used for **non-text graphics** (dots, bars, gauge arcs, left borders, icons; non-text needs ≥ 3:1). **Status text uses the `-fg` on `-bg` pairs.** White text on green or amber fill is not allowed.

**Never colour alone:** every severity also has an icon shape and a text label (● OK · ▲ WARNING · ◆ ALARM · ■ CRITICAL · ⊘ SENSOR), so it stays readable for colour-blind operators.

### 9.3 Typography

```css
body { font-family: Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--text-primary); }
.num, .kpi, .ts, td.num, .chart-readout { font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; }
```

| Role | Size / weight |
|---|---|
| KPI value | 28/600 |
| KPI unit | 14/500 `--text-muted`, separated by a non-breaking space |
| Panel title | 14/600, uppercase, letter-spacing 0.04em |
| Body | 14/400 |
| Table | 13/400 |
| Caption / tag | 12/500 |

**Fixed precision per quantity**, so values never change width:

| Quantity | Format |
|---|---|
| Temperatures | `0.0 °C` |
| Load | `0.00 pu` · `0.0 MVA` · `0 A` |
| Gases | `0 ppm` (C₂H₂ `0.0 ppm`) |
| PD | `0 pC`, `0.0 pps` |
| Ageing | `V 0.00×` |
| Loss of life | `0.0 %` |
| HI | `0.0` [revised 29 Nov, P9 e: the precision the HI is banded at, so the number shown and the band agree; see DECISIONS.md] |

Timestamps are `YYYY-MM-DD HH:mm:ss` IST with a `SIM` label [revised 28 Nov: formatted in the explicit IANA zone `assumptions.site.timeZone` = `Asia/Kolkata`, never the browser's zone; a config test checks it agrees with `utcOffsetMin`]. Every threshold line in a chart is labelled with value and source, e.g. `120 °C · IEC 60076-7`.

### 9.4 Layout (desktop ≥ 1280 px; bands stack below that; not mobile-optimised, an operator-console assumption)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ TX-01 · 132/33 kV, 100 MVA Power Transformer (ONAN/ONAF)  ● LIVE  SIM 2026-11-28 20:14:05 IST │
│ [×1][×60][×600][×3600] [❚❚]        [ Playback ⇄ ]   ⚑ 2 unack     [ ⚙ Simulator controls ]   │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ (PLAYBACK MODE — Viewing 2026-11-07 19:32:00 SIM | 3 new live events | Return to Live)       │  ← only in playback
├───────────────────────┬──────────────────────────────────────┬───────────────────────────────┤
│ BAND 1                │                                      │                               │
│ HEALTH INDEX          │  SVG SCHEMATIC                       │  KPI TILES                    │
│  ◠ 46  POOR           │  conservator ─ tank/oil ─ windings   │  Load   0.92 pu · 92.0 MVA    │
│  restricted? tag      │  HV/LV bushings · radiators + fans   │         1,610 A @ 33 kV (nom) │
│  Principal finding:   │  PD sensor marker · FO probe marker  │  Loss of life 28.4 % (+3.1 h/24 h)│
│  DGA.T2 …  [details]  │  (grey = normal; colour = abnormal)  │  Remaining 14.7 y @V=1 · DP≈468*│
├───────────────────────┴──────────────┬───────────────────────┴───────────────────────────────┤
│ BAND 2                               │                          │                            │
│ HOT SPOT: measured vs IEC model      │ DUVAL TRIANGLE 1         │ PARTIAL DISCHARGE          │
│ [1h][24h][7d][30d]  residual band    │ gate status · zones      │ max pC (1-h mean) vs base  │
│ limits 98/110/120/140 · load (2nd ax)│ incremental trajectory   │ pulse rate · ratio ρ       │
│ forecast: 120 °C in 42 min           │ last 7 gases table       │ H₂ correlation flag        │
├──────────────────────────────────────┴──────────────────────────┴────────────────────────────┤
│ BAND 3  ALARMS [Active | History]                                                            │
│ Sev   State   Rule            Explanation (value vs limit · standard)      Raised (SIM)   Ack │
│ ◆ AL  UNACK   THERM.HS        123.4 °C > 120 °C · IEC 60076-7 [C] · V=16×  20:01:12      [Ack]│
│ ─ playback scrubber (only in playback): |──▲──◆────⚑──────●──| markers: alarms, scenarios ── │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
Simulator controls = right-side drawer (400 px): scenarios + severity, chaos knobs, ingest stats, control actions.
```

Grid: 12 columns, 16 px gutters, 24 px page padding. Band 1 = 3/5/4 columns, Band 2 = 5/4/3 columns, Band 3 = 12 columns.

### 9.5 Components

| Component | Spec |
|---|---|
| **Top bar** | White surface, 1 px bottom border. Live indicator: ● `--ok` "LIVE" (pulse 1 Hz) · ● `--offline` "RECONNECTING" · ● `--warn` "PLAYBACK". [revised 28 Nov, P7] Precedence RECONNECTING > PLAYBACK > LIVE: PLAYBACK shows while the stream is live underneath; if it drops during playback, RECONNECTING wins. Speed = segmented control (primary blue for the selected segment). Unack count badge (crit tint) is clickable → scrolls to alarms |
| **Health gauge** | 180° SVG arc. Grey track with band tick marks at 30/50/70/85. Value arc coloured by band. Big number + band label. `RESTRICTED` slate tag when stale. Principal finding below, with diagnostic code chip + one-line evidence + "details" expanding to all findings with codes and recovery class |
| **Schematic** | Flat 2D SVG, 1.5 px strokes in `--border-strong`, no fills when normal. Regions are coloured **only when abnormal**: windings ← THERM.HS/COOL.RESIDUAL/DGA thermal; oil/tank ← THERM.TO/DGA status; radiators/fans ← COOL.RESIDUAL (fan glyph shows ON/OFF text); PD marker ← PD.LEVEL; FO probe ← `SENSOR.hotspot_fo` [revised 28 Nov: the engine rule id `SENSOR.<channel>` over `quality.temperatureChannels`, not the telemetry channel name `hotspot_fo_c`; the same rule drives the hot-spot tile's `model` fallback]. [revised 28 Nov] Exact mapping: windings ← `THERM.HS`, `COOL.RESIDUAL`, and **DGA thermal** = `DGA.STATUS` or `DGA.RATE.*` active while the gated Duval zone is T1/T2/T3; oil/tank ← `THERM.TO`, `DGA.STATUS`, `DGA.RATE.*`, `DGA.C2H2`. Each region takes the worst severity of its active alarms (`state <> 'NORMAL'`). `LOAD.OVER` colours only the load KPI tile's left border. Bushings are drawn with a "not monitored" dashed outline (honest scope). Hover → tooltip with the governing values |
| **KPI tile** | Label (caption, muted) · value (tabular) · unit · secondary line. Left 3 px border in a status colour only when the KPI is abnormal. Small `model` / `illustrative` / `Check` tags where applicable |
| **Hot-spot chart** (ECharts, canvas) | Series: measured FO (solid `--text-primary` 1.5 px), IEC model (dashed `--text-muted`), min/max band (light grey area) at aggregated resolutions, load on the right axis (thin `--text-muted`). Threshold `markLine`s [revised 28 Nov]: **neutral when healthy**, told apart by line style and weight, not hue: 98 grey dotted (V = 1 reference, never coloured), 110 grey dashed, 120 grey solid, 140 grey solid and thicker. Labels `--text-muted` with value and source, e.g. `120 °C · IEC 60076-7 [C]`. Only the line whose level matches the **current severity of the active THERM.HS instance** (ACTIVE_UNACK/ACTIVE_ACK) is coloured: warning → 110 `--warn`, alarm → 120 `--crit`, critical → 140 `--crit`, its label in the matching `-fg`. Driven by the store's active alarm, never by comparing the measured value with the limit, so the chart follows the engine's on-delay and deadband; on RTN or clear the line returns to grey. The same rule applies to every limit line (PD 2×/5× ← PD.LEVEL). Residual shown as a shaded area between the lines only when `COOL.RESIDUAL` is active. Scenario markers as slate flags. **Series never use status colours.** Range tabs 1 h/24 h/7 d/30 d |
| **Duval panel** (custom SVG, geometry from `@twin/domain`) | Zones as very light neutral fills (alternating `#F1F5F9`/`#FFFFFF`) with grey borders and zone labels, **not the usual rainbow**. Gate banner: "Not evaluated: DGA normal (Status 1)" (muted) when gated. Incremental trajectory: grey polyline, latest point coloured by DGA status. Cumulative point = hollow marker. Table of 7 gases with band chips and 24 h slope |
| **PD panel** | Bar/line of 1-h mean max pC with baseline line and 2×/5× limit lines (neutral dashed/solid, coloured only by the active PD.LEVEL severity, see the hot-spot chart rule) [revised 28 Nov: the 24 h window is fetched at raw 1-m resolution and aggregated to 1-h means in the browser, because rollups have no PD average; series labelled "max pC, 1-h mean"], pulse-rate sparkline, ρ readout, `H₂ corroborates` chip when correlated |
| **Alarm table** | Row left border by severity. Columns: severity badge (icon + text, tint pair), state (UNACK in **bold** + dot. ISA: unacknowledged must be distinct; no blinking), rule title, explanation summary + standard + confidence tag, raised (SIM), duration, count, `Ack` button (primary). Expand row → evidence list, codes, recommendation with one-click action (`Derate to 0.77 pu`) that opens a confirm popover. `retrospective` alarms have a "backfilled" tag. Sort: unack → severity → newest. [revised 28 Nov, P7] Ack is optimistic: a 409 (already acked or closed) does not roll back but refetches the active list and replaces or drops that row; a 500 / network error rolls back. In playback the table shows only "Active at <ts>" from `/playback/state` (rule signal + standard from the catalogue + the value at that time, no stored explanation); Ack and actions are live-only and the History tab is disabled |
| **Playback** | Toggle in the top bar. Scrubber with range presets, alarm (red/amber ticks), scenario (slate flags) and action (blue ticks) markers. Drag → `GET /playback/state?at=` debounced 150 ms. Play ▶ at 1 h/s. All panels render the reconstructed state. Charts show a vertical cursor at `at`. Live SSE keeps running in the background: the banner counts new live alarms so a live event is never missed. [revised 28 Nov, P7] Requests: latest wins (older ones aborted, stale responses dropped); play bypasses the debounce and waits for both the 1 s step and the previous response; it stops at the live edge. Counter: every live `alarm` event that is a new instance (retrospective included) or an escalation (severity up, or back to ACTIVE_UNACK), per transition; acks, RTN, de-escalations and clears don't count; reset on entering and leaving playback; "n+ … · live view resynced" after a resync. Scrubber: native range input (slider semantics), presets 24 h / 7 d / 30 d ending at live now, entry at now − 1 h, ←/→ 1 min, PageUp/PageDown 1 h, Home/End; markers (alarm raises red/amber, sensor slate, info skipped; scenario flags; action ticks) jump on click/Enter; a "Go to" datetime field in the site zone. Charts: the range tab's window **ending** at `at`, labelled "15-min rollup" when it starts before the raw horizon. Panels with nothing reconstructed say "not available in playback" (forecast, 24 h LoL equivalent, PD ρ/baseline/H₂ and limit lines, fan state before the raw horizon, PD chart when its 24 h window is not all raw). Tiles show the bucket avg, with the 15-min max on the secondary line |
| **Simulator drawer** | Visually separated (subtle `--bg-subtle` header "Simulation — not part of operator view"). Scenario cards with severity slider + Inject / Clear, chaos toggles, ingest stats counters, control actions |
| **States** | Loading = grey skeletons (no spinners in panels). Empty = muted text ("No alarms in range"). Stale data = values greyed + "stale since hh:mm" |

### 9.6 Interaction and accessibility

- Every control is keyboard-reachable with a visible `--focus-ring`. `Esc` closes the drawer. `L` returns to Live. [revised 28 Nov, P7] Neither fires in a text-entry field (textarea, select, contenteditable, an input other than range/checkbox/radio/button), and `L` never with Ctrl/Meta/Alt. `Esc` with the confirm popover open closes only the popover. The drawer is non-modal: opening it focuses its heading; `Esc` / Close returns focus to the "Simulator controls" button.
- Alarm table rows are `<tr>` with `aria-live="polite"` on the active-alarm count, not on every tick, to avoid screen-reader spam.
- Respect `prefers-reduced-motion`: disable the live-dot pulse.

### 9.7 Where this deviates from your spec (deliberately)

| Your spec | What I did | Why |
|---|---|---|
| "Voltage/Load" KPI | Load tile shows pu, MVA and LV current at **nominal** 33 kV | Voltage isn't simulated. Showing a fake voltage would contradict the "no fake outputs" rule |
| Status colours "exclusively for health/alarm states" | Kept, **plus**: green never fills the schematic. Normal equipment is grey | ISA-101: normal is neutral. Green is used only on the HI gauge and OK badges |
| Saturated hex values | Used for graphics. Darker `-fg` tones for status text | WCAG contrast (§9.2) |
| Threshold lines in alarm colours (110 amber, 120/140 red) [revised 28 Nov] | Neutral grey lines told apart by dash and weight; only the rung matching the active alarm's current severity is coloured | Colour by exception (ISA-101): a healthy screen shows no amber or red at all, and the coloured line always agrees with the alarm engine (on-delay, deadband), not with a raw crossing |
| Duval "with IEC 60599 normal-threshold gate" | Implemented with proxy thresholds (arXiv bands) | IEC 60599 typical-value tables are paywalled. Labelled [C] |

---

## 10. Deployment and operations

- **One Docker image**, multi-stage: build `packages/domain`, `apps/web` (Vite → `dist`), then `apps/server`. The runtime image is `node:22-slim` with production deps only. [revised 29 Nov, P8] `better-sqlite3` is **not** compiled: it ships N-API prebuilds (incl. linux-x64), so installs use `npm ci --ignore-scripts` (plain `npm ci` ignores its `"gypfile": false` and runs `node-gyp`), followed by a smoke step that opens an in-memory DB. The server runs as compiled JS (`tsc` → `dist`); `@twin/domain` exports `dist` by default and `src` under the `@twin/source` condition (tests, Vite, dev runner).
- **Render free web service** (`render.yaml`): `healthCheckPath: /api/v1/healthz`. Binds `0.0.0.0:$PORT`. Express serves `/api/*` and the static SPA, with fallback to `index.html`. **Same origin: no CORS, no cross-origin SSE.**
- **SSE on Render:** disable compression on `/stream`. Set `Cache-Control: no-cache`, `X-Accel-Buffering: no`, and flush headers immediately. 15 s heartbeat to keep proxies from idling the connection.
- **Env:** `PORT`, `DB_PATH` (default `./data/twin.db`, deleted at boot; [revised 29 Nov] its directory is created if missing, and the image sets `/app/data/twin.db`), `SEED` (default 42), `DEFAULT_SPEED` (60), `LOG_LEVEL`. [revised 29 Nov] `SEED` and `DEFAULT_SPEED` override `sim.clock.seed` / `sim.clock.defaultSpeed`, zod-validated (decimal uint32; one of `sim.clock.speeds`) and logged; a bad value fails boot.
- **CI (GitHub Actions):** `npm ci → lint → typecheck → vitest → build`. Render deploys from `main`. [revised 29 Nov, P8] Plus a Docker job: `docker build`, boot, route/SSE smoke, graceful stop. Wall-time perf tests run only locally (`npm run test:perf`).
- **Observability:** pino JSON logs. `/healthz` exposes `seedMs`, `tickOverruns`, `persistOk`, ingest counters.

---

## 11. Design decisions and trade-offs

| # | Decision | Chosen | Rejected alternatives | Why / revisit when |
|---|---|---|---|---|
| D1 | Asset type | Oil-immersed power transformer | Switchgear, generator | Open, citable physics (IEC 60076-7, Duval, HI tables). Matches RM's flagship sensors |
| D2 | Model type | Physics (IEC) + rules | ML / data-driven | ML trained on my own synthetic data proves nothing. Revisit with real fleet data (hybrid, per CIGRE TB 995) |
| D3 | Language | TypeScript everywhere, **Express 5** | Fastify; Python/FastAPI; Go | Your fluency + one language. Express over Fastify: familiarity outweighs Fastify's speed at 1 Hz × 60 frames. Go matches RM's stack but costs learning time |
| D4 | Real-time transport | **SSE** + REST commands | WebSocket; polling | One-way push. `Last-Event-ID` gives reconnect + replay for free. Plain HTTP. **Changed my mind:** the research doc's default was WebSocket. WS would win if the UI needed high-rate bidirectional messaging |
| D5 | Storage | SQLite WAL, deterministic re-seed | Postgres/TimescaleDB; in-memory arrays | Zero ops, fast, survives free-host wipes by regenerating. Timescale is the documented production path (hypertables, continuous aggregates) |
| D6 | History resolution | Tiered: 15-min rollups (avg/min/max) + 1-min last 24 h + 1-s last hour | Uniform 1-min raw for 30 d; sampled downsampling | Crisp charts at every zoom. Max preserved. Boot ≤ 200 ms [revised 28 Nov: seed budget 1.5 s; measured best warm 870.8 ms Windows / 1,123.4 ms Linux, see DECISIONS.md] |
| D7 | Late/dup/out-of-order | Per-device seq + idempotent upsert + contiguous-release reorder buffer + late → history only | Process-time ordering; global watermark delay; reprocessing the model on late data | Correct history, zero added latency in the normal case, a live model that never rewinds. Rewinding the ODE was rejected: complexity + alarm flapping |
| D8 | Time | Accelerated sim clock, physics ≤ 60 s | Wall-clock only | DGA faults develop over days. ×3600 shows them in minutes. Stale thresholds scaled accordingly (§4.6) |
| D9 | Fault injection | Physics/sensor-layer changes | Writing fake output values | Keeps every signal mutually consistent. The twin must *infer* the fault |
| D10 | Thermal validation | Plant params ≠ twin params; residual alarm | Same params (residual ≡ 0) | Makes the virtual sensor meaningful. Mirrors RM's "thermal model recalibration" |
| D11 | Duval | Gated + incremental | Always-on cumulative | No normal zone. The healthy background reads as T2 [✓ calc] |
| D12 | HI vs alarms | Separate engines. HI with worst-case cap, reason codes, restricted flag | HI-driven alarms; plain weighted average | CIGRE TB 761/858 guidance |
| D13 | Alarm design | ISA-18.2 state machine, deadband, delays, dedup, ack | Simple threshold flags | Prevents chattering/floods. Ack is an operator workflow |
| D14 | UI | ISA-101 colour-by-exception, 2D SVG, ECharts | Colourful dashboard; three.js 3D; Grafana | Faster abnormal detection. 3D costs 3–5 h for no graded value. Grafana would hide the logic being graded |
| D15 | Deployment | Single container on Render free + demo video | Vercel (web) + Render (API) | One URL, no CORS. The video covers cold starts |
| D16 | Ingest transport | In-process adapter behind an `IngestAdapter` interface | MQTT broker; IEC 61850 gateway | Out of time budget. The interface shows where a gateway plugs in |

---

## 12. What production would change

- Ingestion from real IEDs via an IEC 61850/Modbus → MQTT gateway, with edge buffering (BRCB-style). Device auth and TLS.
- TimescaleDB with a retention ladder: raw 7 d → 1-min 90 d → 1-h years.
- Model calibration from heat-run tests and fibre-optic history (fit τo, Δθor, Δθhr). Online bias correction of the residual.
- The real IEEE C57.104-2019 tables (sealed vs free-breathing, O₂/N₂), IEC 60599 typical values, a utility-calibrated HI weighting.
- Multi-asset fleet aggregate (risk register), RBAC, alarm shelving, and an audit export.

---

## 13. Sources

- Rugged Monitoring:
  - RM EYE overview: <https://www.ruggedmonitoring.com>
  - Digital Twin module: <https://www.ruggedmonitoring.com/rm-eye-digital-twin/>
  - Asset Health Index & Condition Codes module: <https://www.ruggedmonitoring.com/rm-eye-electrical-asset-health-index-condition-codes/>
  - Transformer Monitoring System: <https://www.ruggedmonitoring.com/asset-monitoring/transformer-monitoring-system/>
- IEC 60076-7 thermal model, top-oil equation: arXiv 2501.16831 <https://arxiv.org/pdf/2501.16831>. Ageing: arXiv 2509.15933 <https://arxiv.org/pdf/2509.15933>
- IEC 60076-7 parameters (ONAN, Annex E): SP Energy Networks technical note <https://www.spenergynetworks.co.uk/userfiles/file/TechnicalNoteOnCalibrationOfIEC60076_7Model30.pdf>
- DGA bands and HI method: arXiv 2504.15310 <https://arxiv.org/pdf/2504.15310>
- Duval triangle, "fault classification, not detection": Reinhausen <https://shop.reinhausen.com/Resources/The-Duval-triangle-explained-in-3-minutes/>. DGA interpretation guide: <https://shop.reinhausen.com/Resources/The-ultimate-guide-to-DGA-Interpretation/>
- IEEE C57.104-2019 structure: Transformer Technology <https://transformer-technology.com/article-hub/the-data-behind-the-numbers-ieee-c57-104tm-2019-dga-interpretation-guide/>
- CIGRE TB 858 summary <https://electra.cigre.org/320-february-2022/technical-brochures/asset-health-indices-for-equipment-in-existing-substations>. TB 761 via Doble <https://www.doble.com/wp-content/uploads/Doble-Health-Score-eBook.pdf>. TB 995 <https://www.e-cigre.org/publications/detail/995-digital-twins-for-power-transformers-concept-and-future-perspectives.html>
- ISA-18.2 alarm mechanics: ISA InTech <https://www.isa.org/intech/20190205/>. Benchmarks: Emerson <https://www.emerson.com/documents/automation/alarm-management-en-57058.pdf>
- ISA-101 / high-performance HMI:
  - ISA blog (Hollifield) <https://blog.isa.org/the-high-performance-hmi>
  - Control.com "Going Gray" <https://control.com/technical-articles/going-gray/>
  - Automation World <https://www.automationworld.com/article/technologies/hmi-software/great-graphics-debate-going-gray-good-hmis>
- Digital twin definitions:
  - Digital Twin Consortium <https://www.digitaltwinconsortium.org/initiatives/the-definition-of-a-digital-twin/>
  - Integration levels <https://en.wikipedia.org/wiki/Digital_twin_integration_level>
- Event time and late data:
  - Aion (arXiv 2003.03604) <https://arxiv.org/pdf/2003.03604>
  - Kafka/Flink idempotent sinks (arXiv 2410.15533) <https://arxiv.org/pdf/2410.15533>
- Render free tier (ephemeral FS, spin-down) <https://render.com/docs/free>. WebSocket activity change <https://render.com/changelog/free-web-services-now-remain-active-while-receiving-websocket-messages>
- Tutorial concepts: *Digital Twins for Substation Transformers* (YouTube d4Q43FfekRA). Could not be fetched during research, so its concepts were used as summarised by the author
