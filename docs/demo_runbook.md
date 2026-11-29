# Demo video runbook (3–4 min)

Prepared 29 Nov from a local dry run: seed 42, built SPA, `node apps/server/dist/main.js` on a spare port, every segment driven through the same REST calls the UI makes, with alarm/DGA/HI events read off the SSE stream. **Expected values below are dry-run readings, not test assertions**, unless a test is named. Sim time follows the boot wall time (t0), so loads, ambients and exact minutes shift with when you boot. The _shape_ of each segment does not.

**Speed arithmetic.** ×60 = 1 sim-min per wall-s (1 sim-h per wall-min). ×600 = 10 sim-min per wall-s. ×3600 = 1 sim-h per wall-s (1 sim-day in 24 wall-s).

## Plan at a glance

| Take  | Boot  | Segments                                                        | Raw wall time | After jump-cuts |
| ----- | ----- | --------------------------------------------------------------- | ------------- | --------------- |
| **1** | fresh | 1 Healthy → 2 Cooling → (clear) → 5 Chaos + outage → 6 Playback | ≈ 4 min       | ≈ 2:20          |
| **2** | fresh | 3 Thermal fault ×3600                                           | ≈ 1:50        | ≈ 0:35          |
| **3** | fresh | 4 Arcing ×600                                                   | ≈ 0:30        | ≈ 0:25          |
| —     | —     | 7 Close on the architecture diagram (GitHub page)               | 0:15          | 0:15            |
|       |       | **Edited order: 1, 2, 3, 4, 5, 6, 7**                           |               | **≈ 3:35**      |

**Why three takes (state carry-over):**

- **Arcing can't follow the thermal fault.** Gases decay slowly (λ = 1/60 day⁻¹) and the DGA episode stays open for 48 sim-h after the last abnormal sample, so clearing THERMAL_FAULT doesn't reset them. Dry run: after the thermal fault, `DGA.C2H2` was **already active** (C₂H₂ crossed 3 ppm near day 5), so ARCING raised no new C₂H₂ alarm, and gated Duval read **DT, not D2**, because the increment mixed both faults. On a fresh boot, ARCING shows the clean D2 story.
- **Thermal can't follow cooling.** The thermal HI factor uses the 24 h max hot spot. After segment 2 (FO peak ≈ 127 °C) the HI stays at 76.4 Good for a sim-day, which muddies the DGA-driven HI story.
- **Outage and playback can follow cooling.** COMMS.STALE and playback don't depend on the thermal state. The leftover cooling alarms just sit in the table (ack them first).

## Pre-flight (once)

1. **Rebuild the image.** The HI display fix (`f58be45`) is in the web bundle, so a cached image shows the old 0-decimal HI.
   ```powershell
   docker compose down
   ```
   ```powershell
   docker compose up --build
   ```
   Wait for `/healthz` 200 (about 4 s after the build; the log prints `seed_ms`).
2. Browser: a fresh window at `http://localhost:3000`, **zoom 100 %**, window **≥ 1280 px** wide (the §9.4 layout; below that the bands stack), bookmarks bar hidden, no other tabs, notifications off.
3. Close the simulator drawer. The alarm table should show no active alarms (seeded history is acked by `seed`). The indicator reads ● LIVE.
4. Have the GitHub page for segment 7 open in a second window: `https://github.com/rwtchandrpal/digital-twin/blob/main/docs/architecture.md#21-component-diagram` (already on `main`, renders the Mermaid diagram).
5. **Between takes:** `docker compose restart`, then reload the page (F5) once `/healthz` is back. Restart re-seeds from scratch (the DB is recreated at boot). t0 becomes the new wall time.
   ```powershell
   docker compose restart
   ```
6. **Record locally, not on Render.** The Render instance is shared, so anyone's injected scenario or ack would be on screen. An idle spin-down costs about 45 s and a re-seed. Optional: a 5 s shot of `https://tx-01-twin.onrender.com/` loading, to show the deployed copy.

## Take 1 (fresh boot, ×60)

**Before recording: get to the evening load.** `COOL.RESIDUAL` needs the fans running and a load ≥ ≈ 0.75 pu. A degraded forced-air stage changes nothing while the fans are off, and below ≈ 0.75 pu the derate recommendation carries no action, because the target is above the load. The load peaks at 20:00 site time (§5). In the top bar, run **×600** until the SIM clock reads about **18:40**, then switch back to **×60**. At ×600 that's 6 s per sim-hour. If you boot after 18:40 wall time, skip this step.

### Segment 1: Healthy asset (≈ 25 s, ×60)

- **Clicks:** none. Optionally hover the schematic windings to show the tooltip.
- **Expect:**
  - HI **93.1 Very Good**, not 95.8.
    - The §4.7 boot value 95.8 assumes every factor except life scores 4.
    - On the dry-run boot, the load factor scored 3: 0.11 % of the last 7 days was above 1.0 pu, from normal evening peaks. So HI = 100·134/144 = 93.1.
    - Principal finding `LIFE.CONSUMED`, 28.4 %.
    - The seeded HI history holds 93.1, 94.6 and 95.8 depending on the 7-day window, so another boot time can show 94.6 or 95.8.
    - Read it as "93–96 Very Good".
  - Measured vs model hot spot within ~1–3 K (residual 0.8 K at boot; 2.8 K right after the fans switched on).
  - Duval panel: "Not evaluated: DGA normal (Status 1)".
  - No red or amber anywhere. Green only on the HI arc and the LIVE dot.
- **Talk track:** "This is TX-01, a 132/33 kV transformer: a digital shadow with model-based inference and a simulated return path. Everything normal is grey. The fibre-optic hot spot and the IEC 60076-7 model agree within a couple of kelvin, and the Duval triangle is deliberately not evaluated while the gases are normal."

### Segment 2: Cooling degradation (≈ 55 s on screen, ≈ 1:50 raw, ×60)

- **Clicks:**
  1. ⚙ Simulator controls → COOLING_DEGRADATION card → severity **1.0** → Inject → close the drawer (Esc).
  2. Wait. **Jump-cut** the quiet part.
  3. When `COOL.RESIDUAL` appears, expand its row (evidence, codes, recommendation).
  4. Click **Ack** on it. This covers the P7 ack check: UNACK → ACK in the row, and the unack badge count drops.
  5. Click the recommendation's **Derate to … pu** → confirm in the popover.
  6. Watch the hot spot for ~15 s.
- **Expect (dry run, injected at SIM 18:29, load 0.71, fans off):**

  | Wall after inject | SIM         | What happens                                                                                                                                       |
  | ----------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
  | ~10 s             | +10 min     | fans switch ON (top oil ≥ 65 °C). Residual starts to grow                                                                                          |
  | ~25 s             | +26 min     | residual 8.1 K (> 7 K). The residual area appears on the chart only once the alarm is active                                                       |
  | ~43 s             | +43 min     | `THERM.HS` **info** (neutral, no colour)                                                                                                           |
  | **~52 s**         | **+52 min** | **`COOL.RESIDUAL` alarm** (red). Windings and radiators/fans colour. The P4 criterion is 40–55 sim-min (test: 43 min seed 42, 44–50 on seeds 1–20) |
  | ~66 s             | +65 min     | `THERM.HS` → warning; ~84 s → alarm (FO ≈ 121 °C). HI 81.9 → 76.4 Good                                                                             |
  - **Recommendation text:** "Inspect cooling; meanwhile reduce load: keep load ≤ **0.75 pu** … at 20.70 °C ambient (ONAN oil parameters: cooling suspect)".
    - The §4.3 figure 0.77 pu is for 18 °C ambient. The number follows the live ambient (0.75–0.78 pu in the dry run).
    - **Say the number on screen**, not 0.77.
  - **After Derate:** the load steps down to the target. The hot spot turns and falls about 2 K per 5 wall-s (dry run: 120.0 → 116.6 °C in 10 sim-min). The residual stays (the fault is still there).

- **Talk track:** "I inject a cooling fault: the fans still report ON, so no sensor shows it. The twin infers it: measured minus model passes 7 K, and after the 30-minute on-delay `COOL.RESIDUAL` raises, with the evidence, the standard and a conservative derate computed on ONAN parameters. I acknowledge it and apply the derate through the return path, and the hot spot turns down."

**Between 2 and 5 (off camera, ≈ 20 s):**

1. Drawer → COOLING_DEGRADATION **Clear**.
2. Control actions → **CLEAR** (removes the derate).
3. Ack the remaining alarms.

`COOL.RESIDUAL` takes about 3 sim-h (≈ 3 wall-min at ×60) to return to normal. Leaving it RTN/acked in the table is fine.

### Segment 5: Chaos + outage (≈ 30 s, **×60, never ×3600**)

At ×3600 a 20-min outage never goes stale: the stale threshold is 4 sim-h there, vs 240 s at ×60 (§4.6).

- **Clicks:**
  1. Drawer → chaos on.
  2. Raise the rates for the camera: dup **0.2**, reorder **0.2**, late **0.05**. At the defaults (0.05 / 0.05 / 0.01) the dry run saw only 1 reorder and 0 duplicates in 55 frames, which barely moves the counters.
  3. Click **Outage** (20 min).
  4. Keep the drawer open so the ingest counters are visible.
- **Expect:**

  | Wall       | What happens                                                                                                                                   |
  | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
  | ~5 s       | `COMMS.STALE.edge-1` (slate, sensor). HI **RESTRICTED** tag. KPI values greyed "stale since hh:mm"                                             |
  | ~20 s      | outage ends. The buffered frames flush (dry run: `buffered` +19). Stale returns to normal (RTN_UNACK), RESTRICTED clears. The chart has no gap |
  | throughout | `duplicates`, `reordered`, `late` counters climb. No new asset alarms                                                                          |

  The "backfilled" tag appears only if an alarm is _raised_ by the flushed frames. With a healthy asset none is, so don't promise one on camera.

- **Then:** chaos off.
- **Talk track:** "Now I break the transport: duplicates, reordering, late frames and a 20-minute uplink outage. The edge goes stale and the health index is marked restricted rather than pretending. When the link returns, the buffered frames are applied in order and backfill history, duplicates are dropped by the idempotent write, and late frames go to history only, so they can never raise an alarm."

### Segment 6: Playback day −21 (≈ 30 s)

- **Clicks:**
  1. Top bar → **Playback**.
  2. Scrubber preset **30 d**. Point at the markers.
  3. In "Go to", type the date 21 days before today's SIM date at **19:30** → Enter.
  4. Show the banner, the hot-spot tile and chart, the alarm table "Active at …", the HI gauge.
  5. Press **L** (or Return to Live).
- **Expect:** the banner "PLAYBACK MODE — Viewing <date> 19:30 …".
  - Hot-spot tile: the 15-min **avg** ≈ 142–144 °C, with the 15-min max on the secondary line. Scripted 28 Nov: 141.82 °C avg (max 143.31) on a local run, 143.68 °C (max 145.37) on the test seed.
  - Alarm table: `THERM.HS` critical + `LOAD.OVER` active at that time.
  - HI **30.0 Very Poor** (scripted 28 Nov).
  - Charts labelled "15-min rollup (before raw horizon)".
  - Return to Live restores the live values with no refetch.
- **Talk track:** "History is the same data the operator would have had. Here's the overload three weeks ago at 19:30: the hot spot, the alarms active at that moment and the health index at that time, reconstructed, with nothing from after that moment leaking in. L takes me back to live."

## Take 2 (fresh boot): Segment 3, Thermal fault (≈ 35 s on screen, ≈ 1:40 raw, ×3600)

- **Clicks:**
  1. Drawer → THERMAL_FAULT card → **20 ppm/day** (default) → Inject → Esc.
  2. Top bar → **×3600**.
  3. Jump-cut between the zone changes.
  4. Expand the HI principal finding "details" once T3 shows.
  5. **Stop (×60 or pause) by ~100 s wall.**
- **Expect (dry run, wall seconds after inject; noise-free spec in brackets):**

  | Wall  | Sim day  | Event                                                                                     |
  | ----- | -------- | ----------------------------------------------------------------------------------------- |
  | ~12 s | 0.48     | `DGA.STATUS` warning (Status 2, rate only)                                                |
  | ~13 s | **0.53** | `DGA.RATE.ch4` warning. Gate opens: Duval evaluated, **T1** (spec first gated zone 0.542) |
  | ~35 s | **1.40** | **T2** (spec 1.42 ± 0.05; seed-42 test 1.375)                                             |
  | ~38 s | 1.56     | `DGA.RATE.c2h4` warning                                                                   |
  | ~40 s | 1.65     | `DGA.STATUS` → alarm (Status 3)                                                           |
  | ~93 s | **3.86** | **T3**. Principal finding **DGA.T3**                                                      |
  - The trajectory polyline moves T1 → T2 → T3 (P4 test: noise-free T1 0.542 → T2 1.417 → T3 3.792 d).
  - **The HI ends at 72.2 Good.** Dry run: 80.6 (T1) → 73.6 at Status 3 → **72.2 Good** at T3 + Status 3 (DGA score 1). Say "72.2 Good" on camera. (The plan's script and §5 named a lower band; these weights give 72.2.)
  - **Avoid day 5.** C₂H₂ reaches about 3 ppm near day 5. `DGA.C2H2` raises, and the HI flickers between 30 and 72.2: the "C₂H₂ > L4" test has no hysteresis (README limitations). Stop before ~110 s wall.

- **Talk track:** "Now a developing thermal fault at one simulated hour per second. Detection comes first: the 24-hour gas slopes cross their limits. Only then does the Duval triangle open, on the gas increase since onset, and it walks T1, T2, T3: a hotter and hotter fault. The health index drops to 72.2, Good, with T3 as the principal finding and its codes."

## Take 3 (fresh boot): Segment 4, Arcing (≈ 25 s, ×600)

×600, not ×3600. At ×3600 the whole story takes 2 wall-s.

- **Clicks:**
  1. Drawer → ARCING card → default magnitude (30 ppm C₂H₂ over 6 h) → Inject → Esc.
  2. Top bar → **×600**.
  3. After ~12 s → ×60.
  4. Expand the HI details to show the cap.
- **Expect (dry run, fresh boot):**

  | Wall      | SIM                     | Event                                                                                                                |
  | --------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
  | **~5 s**  | +1 h (first DGA sample) | **`DGA.C2H2` critical** + `DGA.STATUS` alarm. HI **30.0 Very Poor** (capped). Gate still closed (on-delay 2 samples) |
  | **~11 s** | +2 h                    | gated Duval **D2**, principal finding **DGA.D2**                                                                     |
  | ~17 s     | +3 h                    | `DGA.RATE.h2` warning                                                                                                |

  This matches the P4 test: `DGA.C2H2` at the first sample after onset, gated D2 at the second sample, HI ≤ 30 by +2 h. The cap shows already at +1 h, because "C₂H₂ > L4 and rising" scores the DGA factor 0.

- **Talk track:** "Arcing: acetylene jumps and the critical alarm fires on the first sample. The health index is capped at 30, because one factor at zero must never be averaged away by the others. One sample later the gated Duval point lands in D2, high-energy discharge. Detection first, diagnosis second."

## Segment 7: Close (≈ 15 s)

- **Clicks:** switch to the GitHub `architecture.md#21-component-diagram` window and scroll slowly over the diagram.
- **Talk track:** "One process: a simulated plant behind a chaos transport, an ingest layer that handles late, duplicate and out-of-order frames, a pure domain core, SQLite and an SSE stream. In production the simulator would be replaced by IEC 61850 or Modbus through MQTT, with TimescaleDB, calibration from heat-run tests and the real IEEE C57.104 tables."

## Fit check

| Seg       | On screen  |
| --------- | ---------- |
| 1         | 0:25       |
| 2         | 0:55       |
| 3         | 0:35       |
| 4         | 0:25       |
| 5         | 0:30       |
| 6         | 0:30       |
| 7         | 0:15       |
| **Total** | **≈ 3:35** |

If it runs long, shorten segment 2's wait (cut from the inject straight to the alarm) and segment 3 (show only the T2 and T3 moments). Don't cut segment 5 or 6: they answer the late-data and history questions.
