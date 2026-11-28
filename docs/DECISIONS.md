# Decisions log

Dated entries: what was chosen, what was rejected, and why. Section references (§) point to `architecture.md`.

---

## 27 Nov 2026: Express 5 over Fastify

- **Chosen:** Express 5 (with native async error propagation) for REST, SSE and static hosting.
- **Rejected:** Fastify (the AI's default recommendation). Also Python/FastAPI and Go.
- **Why:** Familiarity outweighs Fastify's throughput advantage at this scale: 1 Hz ticks with at most 60 edge frames per wall-second, all in one process. The AI's suggestion was overruled. Revisit if the server ever has to handle fleet-scale request rates. (§11 D3)

## 27 Nov 2026: SSE over WebSocket for live push

- **Chosen:** Server-Sent Events (`GET /api/v1/stream`) for server → UI push, with REST for commands.
- **Rejected:** WebSocket (the research doc's original default) and polling.
- **Why:** The data flow is one-way push. SSE gives reconnect plus replay through `Last-Event-ID` for free (backed by a 600-event ring buffer), and it is plain HTTP on the same origin as the UI. **This is the decision I changed my mind on.** WebSocket would win only if the UI needed high-rate bidirectional messaging. (§6.5, §11 D4)

## 27 Nov 2026: Tiered boot seed, adapted to store min/max rollups

- **Chosen:** At boot, the real simulator runs through the real ingest and twin core over 30 simulated days. Storage is tiered by age: 15-min rollups (avg/min/max) for t0−30 d → t0−24 h; raw 1-min rows plus rollups for the last 24 h; raw 1-s rows, re-simulated at a 1-s physics step, for the last hour.
- **Rejected:** Uniform 1-min raw rows for 30 days; sampled or average-only downsampling; upsampling the last hour from minute data.
- **Why:** The tiered seed was my proposal. The adaptation keeps **min/max** in each 15-min bucket, because an average would erase a 6-minute hot-spot spike, and the max is what matters for ageing and alarms. The 1-s last hour is computed physics, not interpolation. Budget: ≤ 200 ms boot. (§3.2, §11 D6)

## 27 Nov 2026: Two-stage thermal model, cooling failure acts on the oil side only

- **Chosen:** IEC 60076-7 differential model in which the oil equation uses the active cooling stage (ONAN: 60 MVA, τo 210 min; ONAF: 100 MVA, τo 150 min). The winding-gradient terms always use K = S / 100 MVA, because internal oil flow is "ON" in both stages. A fan failure therefore changes only the oil-side parameters.
- **Rejected:** The AI's first draft, which also scaled the winding gradient with the cooling stage.
- **Why:** Re-simulating the first draft gave a +24 K hot-spot jump within 15 min of a fan failure, which is unphysical. With oil-side-only loss, the residual grows to 7.1 K @ 15 min, 19.7 K @ 60 min and 40.6 K @ 240 min [✓ calc]. That is a gradual, detectable signal that drives `COOL.RESIDUAL`. (§4.1)

## 28 Nov 2026: THERMAL_FAULT stage timing 1.0 / 0.75 sim-day, then open-ended

- **Chosen:** Stage 1 (CH₄:C₂H₄:C₂H₂ = 85:13:2) lasts 1.0 sim-day and stage 2 (60:38:2) lasts 0.75 sim-day. Stage 3 (25:72:3) then continues until the fault is cleared. `sim.scenarios.THERMAL_FAULT.stage1Days = 1.0`, `stage2Days = 0.75`. The old `rampDays` was removed. Expected outcomes (T2 at ~day 1.46, T3 at ~day 3.83) belong in the P4 scenario test, not in config.
- **Rejected:** Equal thirds over the 5-day ramp.
- **Why:** I simulated incremental Duval with the plant's gas loss λ = 1/60 day⁻¹. Equal thirds end at 41 % C₂H₄ (T2), so the trajectory never reaches T3 and the P4 criterion "T1 → T2 → T3" cannot pass. With 1 / 0.75 / rest, the trajectory reaches T2 at day 1.46 and T3 at day 3.83, and ends at 55 % C₂H₄. This needs severity ≥ 10 ppm/day so the incremental sum reaches the 10 ppm Duval gate inside stage 1. The default is 20 ppm/day. (§5, §4.4)

## 28 Nov 2026: CO₂/CO ratio on incremental gases while a DGA episode is open

- **Chosen:** `PAPER_INVOLVED` uses CO₂/CO < 3 on **incremental** values (gas minus the pre-onset baseline) while a DGA episode is open, and on cumulative values otherwise. "CO rising" = 24 h OLS slope of CO > 10 ppm/day (≥ 6 samples). `dga.paperInvolvement`.
- **Rejected:** Always using cumulative CO₂/CO.
- **Why:** This is IEC 60599 practice. The healthy background ratio is 3000/300 = 10, so a cumulative ratio stays above 3 long after paper starts to degrade. That masks the fault the same way the background masks an early T1 in cumulative Duval. Example: the default THERMAL_FAULT paper term (CO +40, CO₂ +80 ppm/day) gives an incremental ratio of 2, so it is flagged. (§4.4)

## 28 Nov 2026: Band boundaries: gas bands lower-inclusive, HI bands upper-inclusive

- **Chosen:**
  - Gas bands: x ≥ l2From → L2, x ≥ l3From → L3, x > l4Above → L4. This matches the "> 320" in the table. Stored as `dga.bandBoundaryInclusive = { l2From: true, l3From: true, l4Above: false }`.
  - HI bands: Very Poor ≤ 30, Poor ≤ 50, Fair ≤ 70, Good ≤ 85, Very Good > 85. Stored as upper bounds with `hi.bands.upperInclusive = true`.
- **Rejected:** Leaving the edges implicit (architecture §4.4/§4.7 tables give overlapping ranges such as "80–200 | 200–320").
- **Why:** A capped HI (= 30) must always read **Very Poor**, never Poor. The config schema now rejects any cap/band combination that breaks this. Explicit flags mean the P2/P3 code doesn't have to guess at the boundaries. (§4.4, §4.7)

## 28 Nov 2026: THERMAL_FAULT severity range narrowed to 15–20 ppm/day (default 20)

- **Chosen:** `sim.scenarios.THERMAL_FAULT.totalRatePpmPerDay` = 15–20 ppm/day, default 20. This deviates from architecture §5, which gives "Total 5–20 ppm/day".
- **Rejected:** Keeping 5–20 ppm/day.
- **Why:** I re-simulated with the detection gate included: hourly samples, 24 h OLS, CH₄ limit 8 and C₂H₄ limit 5 ppm/day, a 2-sample on-delay, and an incremental sum ≥ 10 ppm. The gate opens at:

  | Severity (ppm/day) | Gate opens                 |
  | ------------------ | -------------------------- |
  | 20                 | day 0.50                   |
  | 15                 | day 0.67                   |
  | 12                 | day 0.83                   |
  | 10                 | day 1.00 (already stage 2) |
  | 5                  | never, within 5 days       |

  Below 15 ppm/day, T1 is never shown. That is realistic, because slow faults are found later, but it breaks the T1 → T2 → T3 demo. The README limitations state this. (§5, §4.4)

## 28 Nov 2026: §4.1 thermal test values revised after independent re-implementation

- **Chosen:** Five corrections to the §4.1 [✓ calc] table, each confirmed by two independent implementations (the P1 test-writing scratch model, and my own Python re-implementation):
  1. **Overload 1.4 pu from 18:00:** 98/110/120/140 °C at **12/19/30/146 min** (was 11/18/29/145). Conditions stated: twin params, ONAF throughout, initial steady state at K(18:00) = 0.602 pu and θa = 21.95 °C, A3 ambient varying, dt = 60 s. Crossing = end of the first step with θh ≥ threshold (now a stated §4.1 convention). Tolerance ±1 min, except **±3 min at 140 °C**: that crossing is near-asymptotic and ill-conditioned (dt = 1 s gives 147.8 min).
  2. **Healthy residual:** "≤ 3.1 K during a 0.8 → 1.4 pu step" replaced by "≤ 3.5 K throughout an 8 h 0.8 → 1.4 pu step (transient and steady)".
  3. **Fan failure:** "steady 124.6" relabelled. Plant steady is **127.0 °C**; 124.6 °C is what the twin's ONAN model predicts.
  4. **Normal Nov day:** twin with fans always on 88.7 °C; twin with the 65/50 °C controller **93.4 °C**; plant (measured) with the controller **95.5 °C**. P4 now asserts plant peak 95.5 ± 2 °C and zero alarms.
  5. **Step-size invariance:** documented cases stay at ≤ 0.3 K; a property test over the operating envelope (load step 0–1.5 pu, θa −10…45 °C, either stage, 1 h) uses ≤ 0.5 K. Extreme 0 → 2.0 pu steps reach 0.63 K.
- **Rejected:** Keeping the old values and widening tolerances to make them pass; keeping the 3.1 K step bound with an invented time window; testing 124.6 as a plant value.
- **Why:** (1) The old overload times were consistent only with a start-of-step time stamp, which contradicts the step case (5/12/22). They passed at exactly the ±1 min edge, and the 140 °C value is not resolvable to ±1 min at all. (2) The 3.1 K bound had no window: the residual passes 3.1 K at ~411 min and settles at the 1.4 pu steady value of 3.17 K, which the 3.5 K steady bound already allows. The bound that matters is 2× margin to the 7 K `COOL.RESIDUAL` threshold. (3) The 124.6 figure was the twin's ONAN steady state, mislabelled as measured. (4) 88.7 °C assumed fans always on; the real twin and plant run the 65/50 °C controller, which turns fans off overnight and gives a hotter evening peak. (5) Explicit-Euler error grows with the size of the load step. A single 0.3 K bound over the whole envelope would fail on physics, not on a units bug; 0.63 K at the extreme is still well below the 2 K alarm deadband. (§4.1, P1, P4)

## 28 Nov 2026: P2 spec clarifications (DGA status, Duval gate on-delay, DGA noise, episode close)

- **Status for "all gases in L1 + a rate exceedance" = Status 2 [D].**
  - **Chosen:** Status 2. Status 1 requires "no rate exceedance" (§4.4), and rising gas is not yet above any level band, so it sits one step up, not two.
  - **Rejected:** Status 1 (contradicts the §4.4 definition); Status 3 (§4.4 reserves 3 for a level above L3, or above L1 _and_ a rate exceedance).
  - **Why:** §4.4 leaves this case undefined, and it is the main THERMAL_FAULT path: the gate opens at day 0.5 on rate alone while CH₄ is still ≈ 30 ppm. Open for P3: whether `DGA.STATUS` raises a warning at this Status 2, or only at 3 because `DGA.RATE.<gas>` already covers the phase, is an alarm-budget decision.
- **Duval gate on-delay: `duval.gate.onDelaySamples = 2` [D].**
  - **Chosen:** the gate condition's abnormal part (status ≥ 2, or a rate exceedance) must hold on 2 consecutive DGA samples. The DGA episode opens on the same run, with onset = the timestamp of the **first** sample of that run (the 7-day baseline ends there). The s ≥ 10 ppm sum check stays per point, with no delay.
  - **Rejected:** opening on a single sample. One borderline sample would open an episode that then needs 48 h to close.
  - **Why:** the 2-sample on-delay was used in the 28 Nov THERMAL_FAULT gate simulation (gate opens day 0.50 at 20 ppm/day) but had no config key. It is now in config with a zod field.
- **DGA measurement noise: Gaussian, σ = max(1.5 % · C, 0.05 ppm for C₂H₂) (`sim.noise.dgaRelSigma = 0.015`, `sim.noise.c2h2FloorSigmaPpm = 0.05`) [D].**
  - **Chosen:** read §4.4's "±3 % relative, plus a 0.1 ppm absolute floor for C₂H₂" as ±2σ (≈ 95 %). Assumption: analyser datasheets quote ± accuracy without a confidence level; ±2σ (≈ 95 %) is our reading [D]. So σ = 1.5 % of the true value, and the C₂H₂ floor is σ = 0.05 ppm: one spec line, one convention. The P4 simulator and the P2 tests both read `sim.noise`.
  - **Rejected:** Gaussian σ = 3 % (treats a quoted ± tolerance as one standard deviation, which overstates the noise ~2×); uniform ±3 % (bounded noise is not how analyser error behaves); a 0.1 ppm σ floor (applies a different reading to the floor than to the relative term in the same spec line).
  - **Consequence of the floor:** at the gate's ~10 ppm incremental sum, the T1-stage C₂H₂ increment is ~0.2 ppm (2 %), and the T1 boundary (4 %) is ~0.4 ppm. A 0.1 ppm σ would put that boundary only 2σ from the T1-stage 2 %; 0.05 ppm puts it 4σ away.
  - **Config:** `dga.measurementNoise` (relativePct 3, c2h2FloorPpm 0.1) is deleted. Nothing in `packages/domain/src` read it (it was the simulator's noise, not the twin's assumed noise). The source spec is kept as the `sim.noise.note` string.
  - **Evidence (behaviour, not justification):** a 1,000-seed sweep in `dga.test.ts`, one 24 h window of hourly samples per seed (1,000 OLS evaluations per gas; 23,000 consecutive-pair C₂H₂ checks):

    | Level                  | H₂       | CH₄      | C₂H₆     | C₂H₄     | CO            | C₂H₂ (check) |
    | ---------------------- | -------- | -------- | -------- | -------- | ------------- | ------------ |
    | Background (§4.4 C_bg) | 0 / 1000 | 0 / 1000 | 0 / 1000 | 0 / 1000 | 0 / 1000      | 0 / 23000    |
    | L3 lower edge          | 0 / 1000 | 0 / 1000 | 0 / 1000 | 0 / 1000 | n/a (no band) | 0 / 23000    |
- **DGA episode close: status 1 and no rate exceedance for `duval.episode.closeAfterNormalH = 48` sim-hours [D].**
  - **Chosen:** the clock starts at the first normal sample after the episode opens and is measured in sim time (not as a sample count). Any abnormal sample restarts it. On close, onset and baseline are cleared, so the next episode takes a fresh 7-day baseline.
  - **Rate exceedance means a rising gas only (slope > +limit).** A gas decaying after a fault clears (e.g. −20 ppm/day) is not an exceedance, so the episode can close.
  - **Rejected:** closing on the first normal sample (one quiet sample mid-fault would reset the baseline and the incremental trajectory); sample-count delays (they change meaning if `sim.clock.dgaPeriodMin` changes); |slope| > limit (an episode would never close while the gas decays).
  - **Why:** the architecture defines when an episode opens but not when it closes. 48 h is two full 24 h OLS windows, so a closed episode means a full day of rates computed entirely from post-fault data, plus a day of margin. The keys were added in P0.1; this records the rule.
