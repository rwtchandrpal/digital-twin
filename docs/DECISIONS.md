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

- **Chosen:** Stage 1 (CH₄:C₂H₄:C₂H₂ = 85:13:2) lasts 1.0 sim-day and stage 2 (60:38:2) lasts 0.75 sim-day. Stage 3 (25:72:3) then continues until the fault is cleared. `sim.scenarios.THERMAL_FAULT.stage1Days = 1.0`, `stage2Days = 0.75`. The old `rampDays` was removed. Expected outcomes (T2 at ~day 1.46, T3 at ~day 3.83; [revised 28 Nov: 1.42 / 3.79, see "P4 spec clarifications"]) belong in the P4 scenario test, not in config.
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

## 28 Nov 2026: DGA.STATUS warns at Status 2; off-delay 2 → 6 samples

- **Chosen [D]:** `DGA.STATUS` keeps both rungs (warning = 2, alarm = 3). Its off-delay goes from 2 to **6 samples**, the same as `DGA.C2H2`. The switch between the options is the ladder itself: deleting the `warning` rung gives "alarm at 3 only", so there is no separate boolean.
- **Rejected:** alarm at Status 3 only (the `DGA.RATE.<gas>` rules "already cover" the rate-only phase); keeping the 2-sample off-delay.
- **Why:** at 20 ppm/day, C₂H₂ crosses its 1 ppm L2 edge at about day 1.75, so noise makes the status flicker 3 ↔ 2. Under "alarm at 3 only", each flicker clears the instance and raises it again, which is chatter (§4.8: "none chattering"). That option would also leave a stable L2 gas with no rate exceedance silent. The 6-sample off-delay removes almost all of the flicker. Evidence from a THERMAL_FAULT sweep (20 ppm/day, hourly DGA, 5 sim-days, 200 seeds, `sim.noise`, real P2 status/rate functions; now `apps/server/test/scenarios/thermal-fault-alarm-budget.test.ts`):

  | Option, STATUS offDelay | Max instances | Mean / max raise + escalate | Seeds where STATUS flickers  |
  | ----------------------- | ------------- | --------------------------- | ---------------------------- |
  | A (warning at 2), off 2 | 4             | 4.44 / 6                    | 71 / 200 (re-escalates)      |
  | B (alarm at 3), off 2   | 5             | 3.44 / 5                    | 71 / 200 (clears, re-raises) |
  | A, off 6 (**chosen**)   | 4             | 4.08 / 5                    | 2 / 200                      |
  | B, off 6                | 4             | 3.08 / 4                    | 2 / 200                      |

  Noise-free timeline: status 2 at day 0.46 (rate alone); `DGA.RATE.ch4` at 0.50; `DGA.RATE.c2h4` at 1.50; status 3 at 1.75; `DGA.RATE.ch4` clears at 2.38. The sweep used a minimal stand-in for the alarm engine; the repo test runs the real `AlarmEngine`.

- **Accepted side effects:** `DGA.RATE.co` raises on ~6 % of seeds (12 / 200), because the fault's CO term (40 ppm/day) sits close to the 50 ppm/day limit. That is inside the ≤ 6 budget. C₂H₂ reaches ≈ 2.87 ppm by day 5, so `DGA.C2H2` (> 3 ppm) fires just after the P4 window. A thermal fault that goes on to produce C₂H₂ is a realistic progression, so the P4 test must **not** assert that `DGA.C2H2` is absent after day 5. (§4.8, §5)

## 28 Nov 2026: P3 alarm-engine semantics

- **On/off-delay convention [D].** The on-timer starts at the timestamp of the first true sample. Any false sample resets it. The alarm fires at the first sample with `ts − tFirstTrue ≥ delay`. The off-timer works the same way, on "value < setpoint − deadband"; a sample inside the deadband band resets it. Example: residual 7.5 K at 1-min samples from t0 fires at exactly t0 + 30 min, and not at t0 + 29 min.
  - **Gaps:** a gap between consecutive samples longer than the stream's stale threshold (§4.6) resets both on- and off-timers. Otherwise two samples either side of an outage could raise an alarm the engine never observed. Shorter gaps don't reset, because the model holds its inputs over them. The caller passes the threshold with each sample (`gapResetMs`), since it depends on speed.
  - **Rejected:** never resetting on gaps; resetting on every gap.
- **Delay units [D].** `min` = sim time. `samples` = the Nth consecutive sample of that rule's own input stream. `null` = 0 (fires or clears on the first sample). SENSOR rules stay in samples, because the quality flags they count are per-sample. This makes their meaning speed-dependent (3 samples = 3 s at ×1, 3 min at ×60), which is documented in the README limitations.
- **Deadbands [D].** `abs`: clear when v < sp − amount. `rel`: clear when v < sp × (1 − amount/100) (`DGA.RATE.ch4`: < 7.2 ppm/day). Both are strict, computed for each rung against that rung's setpoint, and never applied on the raise side. `null`: clear when v < sp (flags and status).
- **Ladders [D].** Each rung has its own on-timer and they share the rule's on-delay. The escalation timer starts when the value first exceeds the higher setpoint. Levels can be skipped: the target is the highest rung held for the on-delay (95 → 125 °C gives one `RAISE` at alarm). De-escalation goes straight to the highest rung still held (v ≥ sp − db) after the off-delay, and **doesn't change the ack state**. A later escalation re-arms ACTIVE_UNACK.
- **Transitions [D]:** `RAISE`, `ESCALATE`, `DEESCALATE`, `ACK`, `RTN` (ACTIVE_UNACK → RTN_UNACK), `CLEAR` (ACTIVE_ACK → NORMAL), `ACK_RTN` (RTN_UNACK → NORMAL by operator ack) and `REACTIVATE` (RTN_UNACK → ACTIVE_UNACK when the condition returns before the ack; same instance, `count++`). REACTIVATE is required by the partial unique index: an RTN_UNACK instance still holds the open slot. `peak` / `last` are in-place updates and aren't emitted. `ack()` returns `NOT_FOUND` / `NOT_ACKABLE` / `ALREADY_ACKED`; the server maps these to 404 / 409 / 409, with no state change on 409.
- **No usable input [D].** A `null` value, or a temperature flagged STUCK or SPIKE, resets the on-timers, and active instances hold their state without clearing. `COOL.RESIDUAL` gets `null` whenever the FO quality is bad (a frozen FO sensor would otherwise create a residual, and SENSOR_STUCK expects "no asset alarm"). `THERM.HS` falls back to the model value.
- **Retrospective [D].** The flag is per sample. An instance is retrospective if a buffered sample _raised_ it. Each event carries the flag of the sample that caused it. The engine ignores any sample at or before the rule's last timestamp, so the domain itself can prove that late data never raises alarms.
- **Info alerts [D].** `info` severity is an ISA alert. It runs the same state machine but doesn't count toward "normal operation: 0 alarms" or the "≤ 6 per scenario" budget, which counts raises + escalations of warning severity and above. The README says "0 alarms, n info alerts".
- **Instance ids [D].** The engine assigns ids from a `nextId` the server passes in (max(alarms.id) + 1), so they can be `alarms.id` directly while the domain stays pure. An id in [first `nextId`, current `nextId`) that is no longer open → `NOT_ACKABLE`. Any other id the engine doesn't hold → `NOT_FOUND` (the server checks the DB first for ids from before boot).
- **Flag rules [D] (AI choice, for review).** `DGA.C2H2`, `COMMS.STALE.<device>` and `SENSOR.<channel>` take value 1 / 0 (the condition is computed upstream: `c2h2Check`, the stale check, the quality bits) against an implied setpoint of 1. `DGA.STATUS` (`op: eq`) is evaluated as "status ≥ rung", which for the integer statuses gives the same rung as equality.
- (§4.8, §6.4, §7.2)

## 28 Nov 2026: P3 data-quality rules

- **Spike [D].** Compared against the **last non-spike sample**: spike if |θ − θref| > `maxDeltaKPerMin` × max(1, dtMin), where dtMin is the time since the **previous** sample (AI choice, for review: measuring dt from θref would let the allowance grow with each flagged sample, so a held step would be accepted after 2 min and the re-baseline would never apply). After `quality.spike.rebaselineSamples` = 5 consecutive spikes, the 5th (still flagged) becomes the new reference.
  - **Rejected:** a literal per-minute rate. At ×1 (1-s frames) the FO noise (σ 0.5 K over 1 s ≈ 30 K/min) would flag every frame. Also rejected: no re-baseline, which would lock out a real step forever.
- **Stuck [D] (AI choice, for review).** STUCK when the current value has been identical for ≥ `windowSamples` (30) consecutive samples **and** load max − min over that whole identical run > `minLoadChangePu` (0.1). With a flat load → not stuck. Measuring over the whole run (not only the last 30) keeps a frozen sensor flagged after the load stops moving. Limitation: at ×1, 30 samples = 30 s and load never moves 0.1 pu that fast, so the detector cannot fire at ×1 (README limitations).
- **Stale [D].** Threshold = max(`periodMultiplier` × period, (`buffers.reorderTimeoutWallS` + `transportLatencyWallS`) × speed), in sim time. Stale when now − lastApplied > threshold (strict); never applied → stale. Edge: 4 s at ×1, 240 s at ×60, 4 h at ×3600. At ×3600 a 20-min outage therefore never goes stale: the P5 outage test, the P7 outage demo and the video segment all run at **×60**.
- (§4.6)

## 28 Nov 2026: P3 health-index rules

- **COOL.RESIDUAL has no HI factor [D].** The alarm is the channel for it (CIGRE TB 761: urgent findings go outside the index). When the thermal factor is < 4 and `COOL.RESIDUAL` is active, the thermal finding's cause is `COOLING_DEGRADED` instead of `OVERLOAD`. `THERM.TO` is alarm only, with no HI effect.
- **PD_CONFIRMED_BY_H2 [D]** is added to the PD finding as evidence and as cause `DIELECTRIC_ACTIVITY`, with no score change. Without the confirmation, the PD finding's cause is `DIELECTRIC_ACTIVITY_SUSPECTED` (AI choice, for review in the `codes.ts` catalogue).
- **COMMS.\* / SENSOR.\*** only set `restricted` (any `COMMS.STALE` or `SENSOR.*` active). A single spike doesn't restrict.
- **DGA "C₂H₂ > L4 and rising" [D]:** rising = 24 h OLS slope > `dga.c2h2RisingPpmPerDay` = 0.25 ppm/day; a null slope = not rising.
  - **Rejected:** slope > 0, which flips on noise. A flat 3.5 ppm would flicker between s = 0 and s = 1 and switch the HI cap on and off.
  - **Noise floor:** σ ≈ 0.05 ppm and Σ(t − t̄)² ≈ 2.0 day² for 24 hourly samples give σ_slope ≈ 0.035 ppm/day, so 0.25 is about 7σ. That is still below the ≈ 0.55 ppm/day stage-3 net rate. Verified by a 1,000-seed sweep in `hi.test.ts` (flat 3.5 ppm → 0 flips; 0.6 ppm/day ramp → detected).
- **Duval for the DGA factor [D]:** the gated zone (the incremental point while an episode is open, otherwise cumulative; `null` when the gate is closed). Severity ranking for the property test: none / PD / T1 / T2 < T3 / D1 / DT < D2.
- **Never-known input [D].** A factor with no data ever is **left out of both the numerator and the denominator**, `restricted` is set, and the finding says "no data". The cap still applies to the known factors. If no factor is known, HI and band are `null`.
  - **Rejected:** scoring it 4, which claims a healthy reading that doesn't exist.
- **Rounding before banding [D].** HI is rounded to 1 decimal first, and the band is taken from the rounded value, so the displayed number and the band never disagree (30.04 → "30.0 Very Poor", never "30.0 Poor").
- **Inputs [D].** θh uses the same source as `THERM.HS` (FO when its quality is good, else the model), with spike samples excluded. Principal finding: largest w·(4 − s), then the lower score, then config weight order (dga, thermal, pd, life, load). With every factor at 4 the principal is `null`.
- **Rolling windows [D].** Both are half-open, (now − W, now]: a sample exactly 24 h old has expired. The 24 h max θh is an exact monotonic deque. The 7-day % above 1.0 pu weights each sample by `tᵢ − tᵢ₋₁`, capped at `hi.scores.load.maxSampleGapS` = 60 s (longer gaps are missing data). Above means strictly > `overPu`. The denominator is the covered time. 1-min buckets (`hi.scores.load.bucketMin` = 1) keep memory bounded at any frame rate, with an error of at most one bucket.
- (§4.7)

## 28 Nov 2026: P3 alarm recommendations

- **Chosen [D]:** the DERATE target = `recommendDerate`(twin, current ambient, `THERM.HS` warning setpoint, conservative = `COOL.RESIDUAL` active) / `puBaseMva`, rounded to 0.01 pu. The action is attached only when the target is below the current load.
  - `THERM.HS` → DERATE.
  - `COOL.RESIDUAL` → DERATE, always conservative (0.77 pu at 18 °C).
  - `THERM.TO` → `FANS_FORCE_ON` when `fan_cmd = 0`, unless `COOL.RESIDUAL` is active: then the fans aren't working, so DERATE (conservative) instead.
  - The explanation is rebuilt on every RAISE / ESCALATE / DEESCALATE / REACTIVATE.
- (§4.3, §4.8)

## 28 Nov 2026: P3 implementation choices

- **Flag rules ignore `op` [D].** A flag rule (a `thresholdsFrom` that doesn't resolve to a number for the instance: `DGA.C2H2`, `COMMS.STALE.<device>`, `SENSOR.<channel>`) raises on value ≥ 1, whatever its config `op` says. `COMMS.STALE` is written `op: gt` in config (it describes the underlying "seconds > threshold" check), so evaluating 1 > 1 would never fire. The test `COMMS.STALE.edge-1 (flag, null delays)` caught this.
- **Rule-state reset on clear [D].** When an instance closes (CLEAR or ACK_RTN), the rule's timers reset, so the next instance needs a full on-delay from a fresh true sample.
- **RTN_UNACK and peak [D].** While an instance is RTN_UNACK, `lastValue` keeps updating but `peakValue` doesn't. A REACTIVATE folds its value into the peak.
- **Bucket expiry [D].** A 1-min bucket of the 7-day load counter is dropped once its end is at or before now − 7 d. A partly expired edge bucket stays until then, which is the ≤ one-bucket error documented above. The 24 h deque drops entries at exactly 24 h, and `max()` also re-checks the window, so a query at a later `now` without a push is still exact.
- **HI standard refs for life and load [C].** Life → IEC 60076-7 (ageing rate V, loss of life, [V]); load history → IEC 60076-7 loading guide [C]. DGA uses the `DGA.STATUS` rule ref, or the Duval ref when a zone is present; thermal and PD use their alarm-rule refs.
- **Chatter test uses a slow oscillation too [D].** A ±1 K oscillation with a 1-min period never spends 5 min below 120 °C, so the off-delay alone prevents chatter and a deadband mutation survives. The 20-min-period case and the deadband-0 control are the ones that kill the "deadband 2 → 0" mutation.
- **Mutation check (P3).** 18 mutations, all killed after one test was strengthened: the deque-expiry mutation (`<=` → `<`) first survived because `max()` re-checks the window; a memory test now pins expiry at exactly 24 h.
- (§4.7, §4.8)

## 28 Nov 2026: P4 twin core pulled forward from P5 (minimal)

- **Chosen (AI choice, for review):** `apps/server/src/core/twinCore.ts` holds the per-frame orchestration from the P5 checklist, in minimal form.
  - **Edge frame:** quality (spike, stuck) → `ThermalModel` (twin params, stage from `fan_cmd`) → residual (FO − model; `null` when FO quality is bad) → ageing (FO if good, else the model) → `AlarmEngine` (`THERM.HS`, `THERM.TO`, `LOAD.OVER`, `COOL.RESIDUAL`, `PD.LEVEL`, `SENSOR.*`).
  - **DGA frame:** 24 h OLS rates → C₂H₂ check → status → episode → pre-onset baseline → gated + incremental Duval → CO₂/CO → `DGA.STATUS`, `DGA.RATE.<gas>`, `DGA.C2H2`.
  - **Staleness:** `checkStale(now)` evaluates `COMMS.STALE.<device>`.
  - **Left for P5:** HI snapshots, the forecast, PD-baseline learning and persistence. Ingest transport and the DB stay outside the core.
- **Rejected:** a throwaway test harness, because P5 would have to re-derive the same wiring. Also rejected: checking the scenario criteria without the twin, because those criteria are twin outcomes.
- **Why:** four P4 criteria (normal run gives 0 alarms, T1 → T2 → T3, `DGA.C2H2`, `COOL.RESIDUAL` timing) can only be checked through the real domain code.
- **Details [D] (AI choice, for review):**
  - **COMMS.STALE:** evaluated **only** by `checkStale` (once per tick), never on frame arrival, so a single evaluator owns the rule. A device that has never been applied counts as stale (§4.6).
  - **THERM.TO:** uses measured top-oil when its quality is good, otherwise the model top-oil (the same fallback as `THERM.HS`).
  - **PD.LEVEL:** gets `null` until a PD baseline is set (`setPdBaseline`). P5 learns the baseline at boot; the P4 normal-run test learns it from the run's first day.
  - **Out-of-order frames:** a frame at or before the last applied `eventTs` of its stream is ignored and counted in `stats.outOfOrder`. Ingest (P5) owns ordering.
- (P4, P5)

## 28 Nov 2026: P4 contracts in the domain

- **`@twin/domain` `types.ts` [D]:**
  - Defines `EdgeFrame`, `DgaFrame`, `Frame`, `EdgeChannels`, `DgaPpm` and the asset/device id constants exactly as in §6.1.
  - §6.1 places these in `@twin/domain/types.ts`, but nothing defined them before P4.
  - Devices, ingest and web share this one definition.
- **`OilStageParams.ratingMva?` [D] (AI choice, for review):**
  - An optional oil-side stage rating, used only by the plant for `COOLING_DEGRADATION` (S_stage,ONAF → 100 − 40·sev).
  - The winding gradient still computes K against the nameplate ONAF rating, so the 27 Nov "oil side only" decision holds by construction.
  - The field is optional, so the P1 tests and the twin are unchanged.
  - **Rejected:** changing `ratingMva.onaf`. It would also scale K, which reproduces the rejected +24 K draft; mutation 13 shows the tests catch it.
  - **Also rejected:** a second, plant-only copy of the thermal ODE.
- (§4.1, §5, §6.1)

## 28 Nov 2026: P4 simulator conventions

### New config keys [D] (AI choice, for review)

- **`assumptions.site.utcOffsetMin = 330` (IST).**
  - The §5 load hours, A3 ambient hours and weekends are site-local; sim time is UTC epoch ms.
  - Weekend means Saturday and Sunday.
- **`sim.load.ar1RefStepMin = 1` and `sim.load.ar1Note`.**
  - The §5 "AR(1) φ = 0.95, σ = 3 %" is read as **multiplicative**: K = K_base·(1 + ε).
  - σ is the **stationary** σ, and φ applies per sim-minute.
  - So φ_dt = φ^(dt/60 s), with innovation σ·√(1 − φ_dt²). The noise statistics then don't depend on the step size (tested at dt 1 s and 60 s).
  - **Rejected:** φ per substep, because the process would then change with speed.
  - **Rejected:** σ as the innovation σ, because the stationary σ would be ≈ 9.6 %, which is unrealistic.
- **`sim.ambient = { ar1Phi 0.99, ar1SigmaC 0.5, ar1RefStepMin 1 }`.**
  - An additive weather perturbation on A3.
  - It gives the ambient stream (needed for "one stream per subsystem") something to draw.
  - It is small by design: σ 0.5 °C, correlation ≈ 100 min.

### Physics

- **Step convention [D].**
  - A step from t to tsMs uses load and ambient evaluated at tsMs, and the fan stage decided from top-oil at t. This is the order `tools/verify_thermal.py` uses.
  - The frame stamped tsMs reports those inputs, so the twin integrates exactly what the plant used.
- **Initial state [D].**
  - The plant starts at steady state at t0, never at ambient (§1 trap).
  - Fans start ON if the ONAN steady top-oil would reach `onTopOilC`, otherwise OFF.
  - Mutation 10 (initialise at ambient) is killed.
- **Gas [D].**
  - b_g = 0, so C_bg is the healthy equilibrium.
  - The thermal term comes from `dga.thermalTerm`. Concentrations are clamped ≥ 0.
  - The analyser uses `sim.noise`: σ = 1.5 %·C, C₂H₂ floor 0.05 ppm, clamped ≥ 0.
- **PD [D].**
  - One log-normal draw per substep. That gives a per-minute max at ×60 and above, and a per-second max at ×1.
  - The pulse rate gets the same `logSigma` scatter.
  - A noise burst starts with p = 1 − (1 − probPerSimHour)^(dt/1 h).
- **Sensor layer.**
  - σ is 0.3 °C for ambient and top-oil, and 0.5 °C for FO. Load, `fan_cmd` and PD pass through unchanged.
  - `SENSOR_STUCK` freezes the FO output at its last value.
  - Normals are drawn whether or not the channel is stuck, so the random sequence never shifts.
- **PRNG.**
  - Six mulberry32 streams: `load`, `ambient`, `gas` (the DGA analyser), `pd`, `sensor`, `chaos`.
  - Seeds = murmur3-fmix(master ⊕ FNV-1a(name)).
  - `NormalSource` uses both Box–Muller outputs in the hot loops, which halved the noise cost.

### Transport

- **Devices.**
  - `edge-1` emits one frame per substep, with seq starting at 1.
  - `dga-1` emits on the grid t0 + k·`dgaPeriodMin`, so the first frame is at t0 + 60 min.
  - `DeviceUplink` holds frames while the link is down. On reconnect it flushes them in seq order with `buffered: true`, ahead of the live frame. Edge and DGA follow the same rule.
- **Chaos [D] (AI choice, for review).**
  - A "tick" is one wall tick. Delayed frames are released by `endTick()` **after** that tick's own frames, so at ×60 a 1-tick delay really arrives behind the next frame.
  - Without that rule, reorder at ×60 would do nothing. Mutation 9 shows the test catches it.
  - Each frame draws four uniforms, from the chaos stream only. Late (3–5 ticks) takes precedence over reorder (1 tick), and a dup copy shares the original's delay.
  - The outage is independent of `enabled`. It is a one-shot window [now, now + outageMin) in sim time.

### Scenarios and control

- **Scenarios [D].**
  - **Severity meaning:**
    - OVERLOAD: K in pu.
    - COOLING_DEGRADATION: the severity itself.
    - THERMAL_FAULT: total ppm/day.
    - ARCING: C₂H₂ ppm added over 6 h, with H₂ = `h2AddPpm.default` unless given.
    - PD_ACTIVITY: the median multiplier. The H₂ rate is interpolated linearly over the multiplier range, so ×4 gives 2 ppm/day.
    - SENSOR_STUCK: no severity.
  - An out-of-range severity is a `VALIDATION` error.
  - **Durations:** OVERLOAD defaults to 3 h (range 2–6 h). ARCING ends after its 6 h. The others are open-ended unless `durationMin` is given.
  - **Conflicts:** two scenarios of the same type that overlap in time (scheduled or active) are a `CONFLICT` (API 409).
  - **Stacking:** AR(1) noise stays on top of an OVERLOAD override, and `DERATE` caps the load after both.
- **Seeded incidents.**
  - They are scheduled through the same engine with `startMs` before boot and `source: 'seed'`.
  - A 30-day walk in the test gives exactly 180 overload minutes and 360 PD minutes, with events at −486 h, −483 h, −286 h and −280 h.
- **Control.** `FANS_FORCE_ON`, `DERATE {targetPu ∈ (0, 2.0]}` and `CLEAR`, each emitted as `{id, tsMs, type, params, issuedBy: 'operator'}`.

### Tests

- **Tests [D].**
  - The 30-day performance test asserts the best of 3 warm runs against `seed.budgetMs`. A single cold run was flaky under parallel test load (264 ms once).
  - The gas dt-invariance check compares 1 s and 60 s steps to 3 decimals. The real Euler difference is ≈ 1e-4 ppm; a ×60 units bug is caught by orders of magnitude.
- **Mutation check (P4):** 20 mutations, all killed. These are the mutation numbers referred to above.
  1. Substep formula.
  2. A shared PRNG stream.
  3. Chaos drawing from the load stream.
  4. Gas λ halved.
  5. Gas dt in minutes.
  6. `stage1Days` set to 0.9.
  7. `COOL.RESIDUAL` on-delay set to 20.
  8. No dup path.
  9. Early reorder release.
  10. Plant initialised at ambient.
  11. Plant dt in minutes.
  12. τo not blended.
  13. Degradation also changing K.
  14. Fan thresholds swapped.
  15. No `buffered` flag.
  16. Unscaled AR innovation.
  17. `SENSOR_STUCK` ignored.
  18. DGA first sample at t0.
  19. Residual sign flipped.
  20. Baseline not used (cumulative Duval).
- (§2.3, §3.1, §5, §6.1, §6.2)

## 28 Nov 2026: P4 findings for review (no spec value changed)

1. **The normal 3-day peak of 95.5 ± 2 °C depends on the seed [for review].**
   - The noise-free plant peak is **95.45 °C**, so the architecture's 95.5 reproduces exactly. That is now its own test, at ±0.2.
   - Seed 42 with noise gives **97.35 °C**, which passes.
   - Across seeds 1–100 the peak is min 94.6 / median 98.0 / p95 100.3 / max 100.7, and **63 of 100 seeds fall outside 95.5 ± 2**.
   - The +2.5 K median offset comes mostly from the 3 % load AR(1). FO noise alone adds about +0.75 K over 4,320 samples.
   - **Options:** (a) assert 95.5 ± 2 only for the noise-free run and give the noisy run its own band; (b) keep seed 42 as the stated criterion.
   - I kept the spec as written.
2. **THERMAL_FAULT crossing days [for review].**
   - Analytically (λ = 1/60 d⁻¹, 20 ppm/day, stages 1.0 / 0.75 d), the incremental pC₂H₄ reaches 20 % at hour 33.23 and 50 % at hour 90.46.
   - The first hourly samples after those are hours 34 and 91, which is **1.417 d and 3.792 d**. That is what the twin shows.
   - The spec's 1.46 and 3.83 are each one sample later. Both still lie inside the ±0.05 d tolerance (≈ 1 sample), so nothing was changed.
   - **Suggest:** restate them as 1.42 / 3.79.
3. **ARCING "Duval D2 at the first sample" conflicts with the P2 gate on-delay of 2 samples [for review].**
   - At the first sample after onset (+1 h, C₂H₂ +5 ppm), `DGA.C2H2` raises critical and the composition already classifies as D2.
   - The gate is still closed at that point (on-delay 2), so the gated D2 (incremental and cumulative) appears only at the **second** sample (+2 h). The test asserts that.
   - **Options:** let a C₂H₂ rise (status 3 via `c2h2Check`) bypass the gate on-delay, or reword the criterion.
4. **Performance [for review].**
   - 30 sim-days of plant and devices at a 60 s step take **~100 ms cold and ~64 ms warm** in isolation. After other tests in the same file have made the call sites polymorphic, they take ~146 ms.
   - That is a large share of P5's 200 ms seed budget, before the core and SQLite are added.
   - P5 may need the documented fallback (alarm evaluation for the last 7 days only) or more optimisation.

- (§3.2, §5, P4 criteria)

## 28 Nov 2026: P4 spec clarifications (user decisions on the four P4 findings)

All four are **user decisions**, made on the AI's findings above.

1. **ARCING criterion reworded; the gate is not bypassed [revised].**
   - New criterion: "`DGA.C2H2` critical and Status 3 at the first sample after onset; gated Duval D2 at the second sample (+2 h), because of the 2-sample gate on-delay."
   - Detection is immediate and diagnosis follows, per IEC 60599.
   - **Rejected:** letting a C₂H₂ rise bypass the gate on-delay.
   - **Test:** keeps the +2 h gated-D2 assertion, and adds (a) `DGA.C2H2` raising on the first post-onset sample and (b) the HI DGA factor reaching 0 with HI ≤ 30 (Very Poor) by +2 h.
   - **Measured:** +1 h: Status 3, gate closed, HI 72.2. +2 h: gated D2, HI 30.0 (Very Poor), raw 44.4, capped.
   - The core has no HI snapshot yet (P5), so the test computes the HI with `computeHealthIndex` from the core's outputs at +2 h. Those outputs are the gated DGA result and the 24 h max hot spot. PD, life and load are left unknown, which cannot lift the cap.
   - Architecture §5 and the plan's P4 line are updated.
2. **Normal-run peak check split [revised].** The single-seed 95.5 ± 2 °C check is replaced by two checks:
   - (a) noise off: plant peak **95.45 ± 0.2 °C**;
   - (b) a 100-seed sweep with noise on: **zero alarms of warning severity or above on every seed** (DGA status also 1 on every sample).
   - No noise parameter was changed.
   - **Sweep, seeds 1–100** (measured FO peak, after the OLS fix below): p5 96.02 / median 98.30 / p95 100.57 / min 95.36 / max 101.95 °C.
   - **Info alerts:** 42 in total, on 26 of 100 seeds, at most 2 per seed (`LOAD.OVER` ×21, `THERM.HS` ×21). Warnings and above: 0.
   - Before the OLS fix, 3 seeds raised a warning (see the next entry).
   - These figures replace the 100-seed numbers in the findings entry above, which came from a plant-only sweep.
3. **THERMAL_FAULT T2/T3 restated as 1.42 / 3.79 d [revised].**
   - These are the first hourly samples after the analytic crossings at hours 33.2 and 90.5. The tolerance stays ±0.05 d.
   - **Measured, noise-free:** T1 0.542, T2 1.417, T3 3.792 d. Seed 42: 0.500 / 1.375 / 3.750 d.
   - Architecture §5 and the plan are updated.
4. **Seed budget: no action in P4.**
   - The 7-day alarm fallback (§3.2) **must not** be used. It would drop the day −21 overload alarms that P5's seed check and the P7 playback demo need.
   - If P5's measured `seed_ms` is over 200 ms, relax the budget to ≤ 1 s with a logged reason. Do not cut history.
   - This supersedes the "documented fallback" mention in finding 4 above. Architecture §3.2 and the plan's P5 seed line are updated.

- (§3.2, §5, P4, P5)

## 28 Nov 2026: OLS cold-start fix: `dga.rate.olsMinSamples` 6 → 12 (user decision)

- **Cause:**
  - At cold start the first slope is fitted on 6 hourly points, so its noise is about 8× larger than with a full 24 h window.
  - In the 100-seed normal sweep, 3 seeds raised a `DGA.STATUS` warning at hour 6: seed 18 C₂H₆ +8.6, seed 44 CO +65.4, seed 56 CO +51.4 ppm/day. Every later sample was back to Status 1.
  - The P2 1,000-seed sweep only tested full 24 h windows, so it missed this.
- **Chosen:** `dga.rate.olsMinSamples = 12` (half the window). With 12 points the slope noise is about 2.9× lower than with 6.
- **Rejected:**
  - Warming up the test with gas history: P5's day −30 cold start would keep the bug.
  - A 2-sample on-delay on `DGA.STATUS`: it hides the symptom and delays real detection.
- **Trade-off:** for 12 sim-hours after a cold start or a DGA outage there are no rate alarms. Level bands and the C₂H₂ check still work. This is listed in the README limitations.
- **Note:** the key counts samples, so it assumes hourly DGA. Revisit it if `sim.clock.dgaPeriodMin` changes.
- **Verification:**
  - **New P2 cold-start sweep:** 1,000 seeds at background. Each seed's window fills from n = 12 to 24 hourly samples, and every partial window is evaluated. Result: **0 exceedances for every gas**.
  - **Worst slope as a fraction of the limit** (it occurs at n = 12): H₂ 0.306, CH₄ 0.250, C₂H₆ 0.312, C₂H₄ 0.185, **CO 0.583**. All are below the 80 % stop line.
  - **Re-checked:** the full-window sweeps (background and L3 edge, both 0), the THERMAL_FAULT alarm budget, and the P4 Duval T1 → T2 → T3 timing (unchanged: first gated zone at day 0.542 noise-free / 0.500 seed 42, T2/T3 1.417 / 3.792 d). The 100-seed normal sweep now has 0 warnings or above.
  - **Test change:** the units test used 10 samples, now below the minimum, so it uses a full 24 h window. Its expected value is unchanged.
  - Architecture §4.4 (rates, CO rising), the plan's P2 line and the CLAUDE.md trap table now say ≥ 12.
- (§4.4, P2, P4)

## 28 Nov 2026: P5 spec decisions (user decisions on the twelve P5 findings)

All are **user decisions** on the AI's findings unless marked "AI choice, for review". Architecture §3.1, §3.2, §4.5, §4.6, §6.3, §6.4, §6.5, §7.2 and the plan's P5 criteria are tagged [revised 28 Nov].

- **a) Seed watermark [D].** The rollup-only tier (t0−30 d → t0−24 h) has no raw rows, so a replay would insert them and merge the rollup twice.
  - **Chosen:** a fixed per-device watermark. `W_edge` = last edge seq of the rollup-only tier, `W_dga` = 0. seq ≤ W → `duplicates++`, no DB touch. Persisted in `ingest_watermark(device_id, seq)`.
  - **Rejected:** a moving contiguous low-watermark (an unfilled gap stalls it and needs an unbounded seen-set above it).
  - **Why exact:** the seed runs without chaos, so every seq ≤ W was stored (as rollups). Live raw rows are never pruned, so W never moves.
  - **Test:** replay the FULL seeded stream, both tiers.
- **b) `n_model` [D].** Model-derived rollup columns average over `n_model`; max and end values skip NULLs.
  - **Late edge rows:** new quality bit `UNSCORED` (4) [D]. `quality = 0` was rejected because 0 reads as "good".
  - **Late DGA rows:** raw ppm only, every derived column NULL, `status` NULL, `gated = 0`.
- **c) Raw horizon.** The fixed sim time t0−24 h. Any `/telemetry` range starting before it uses buckets ≥ 15 m. `min`/`max` are `null` where the rollup has no column. README limitation: 4 points per hour in old history.
- **d) Seed events don't enter the SSE ring.**
- **e) Gap substeps.** For a gap > `maxStepSec`, the twin runs ⌈gap / maxStepSec⌉ substeps holding the previous frame's inputs; the new frame's inputs apply on the final substep only. With no gap this is the old behaviour. Ageing integrates over the same substeps. §7.2 reworded.
  - **Correction to the finding (AI):** chaos `late` delays single frames, so a gap is usually 1–2 frames, not 3–5 sim-h as first stated. A multi-hour gap needs many consecutive missing frames. The fix still applies to every gap > `maxStepSec`.
  - **Tests:** 5 sim-h gap within 0.3 K of a gap-free run; ×3600 with chaos late for 30 wall-s → no NaN, no thermal alarm. Mutation: one Euler step over the whole gap.
  - **Ageing source on held substeps [D] (AI choice, for review; directed on review 28 Nov):** the held last good FO hot spot, i.e. the previous frame's FO value if its quality was good, else the model θh. The new frame's θh source applies on the final substep only. First implementation used the model θh on every held substep (rejected: it ignores a good measurement just because the next one is late).
  - **P4 ageing test change (accepted on review with conditions).** `twinCore.test.ts` "ageing accumulates…" now feeds 60 contiguous 1-min frames (expected 1 h at V = 1, unchanged). The original input (one frame after a 1-h gap, FO 98 → 98) is its own test with a hand-derived value. 60 substeps of 1 min, V(θ) = 2^((θ − 98)/6):
    - old input under the first (model-θh) rule: θm = 80.892 °C, V = 0.138572 → ΔLoL = (59·0.138572 + 1)/60 = **0.152930 h** (measured 0.1529296); the whole difference from 1 h is the 59 held substeps' θh source;
    - under the hold rule: FO 98 → 98 = (59·1 + 1)/60 = **1 h**; FO 98 → 104 = (59·1 + 2)/60 = **61/60 h** (one Euler step would give 2 h); previous FO a spike (98 → 150) → model θh on the held substeps = **0.152930 h**.
    - `gap.test.ts` (1): its ageing expectation followed the first rule (Σ V(θh_model)); it now follows the hold rule, 299·V(FO before the gap)·Δt + V(new θh)·Δt, same 1e-9 relative tolerance. The thermal criterion (0.3 K) is unchanged.
    - Mutations, all killed: ageing dt in minutes or seconds instead of hours (the original P4 target, killed by the 60-frame test and the gap tests), dt of the whole gap per substep, held source always model, held source always FO.
- **f) PD baseline** is learned and set inside the seed at t0−23 d. The HI PD factor is "no data" (restricted) for seeded days −30…−23 (README). Test: the day −12 `PD.LEVEL` warning exists.
- **g) No `checkStale` during the seed.** It starts on the first live tick.
- **h) Time anchoring.** t0 = boot wall time floored to the whole minute. Incidents at site-local (IST) clock times on the local calendar day N days before t0's local date. §3.2 now says "identical for the same t0; PRNG streams identical regardless".
- **i) Alarm lists and seeded acks.**
  - `active` = `state <> 'NORMAL'`. Playback "active at ts" = the last `alarm_events` row ≤ ts for that alarm is not NORMAL.
  - **Seeded RTN_UNACK alarms are acked by the seed** at seed end: actor `seed`, `acked_by = 'seed'`, `acked_at` = seed end, written as a normal `alarm_events` transition, never `operator`. A seeded alarm still ACTIVE at t0 stays active and is reported.
  - **Rejected:** leaving them unacked (fails P6's healthy-screen check; the demo would open with an unack count from weeks ago).
  - The actor enum gains `seed` [D] (domain `AlarmEvent.actor` and `alarm_events.actor`). README: "seeded history is acknowledged by the seed, labelled as such".
- **j) SSE ids** stay numeric and monotonic, with the counter starting at the boot wall time in ms (injected in tests; < 2^53). An id from an earlier process is below the new ring's minimum, so the existing "not buffered → resync" rule covers restarts. No bootId string.
  - **Rejected:** `<bootId>-<n>` ids (needs client parsing, breaks "numeric id").
- **k) Seed row counts:** 2,880 or 2,881 rollups depending on t0 alignment, plus the open bucket [revised 28 Nov, user decision on review], 4,980 raw edge rows, ≈ 46,740 edge frames through the core, 720 DGA rows, 2,880 HI snapshots. §3.2 updated.
- **l) In-memory seed rollup** with the same pure merge function; the live path keeps the per-frame merge guarded by `changes === 1`. Equivalence test: same rows merged in memory vs through the live DB path → identical `telemetry_15m`. Budget: best of 3 warm ≤ 200 ms, else ≤ 1 s (`seed.relaxedBudgetMs`) with a logged reason. History is never cut; `seed.fallbackAlarmEvalLastDays` is removed from config so the forbidden fallback can't be wired up.
- **Smaller choices.**
  - The 2 s gap timeout runs from the oldest held frame's arrival (wall).
  - `hiLite` is recomputed every tick. A `health` event is persisted and emitted on each 15-min boundary **or** when band or `restricted` changes, so history and the gauge agree.
- **AI choices, for review:**
  - **SSE snapshot:** carries the latest ring id but is not stored in the ring. A replay (`Last-Event-ID` / `?since=`) sends only the missed events, without a new snapshot. `resync` is sent alone.
  - **Playback before the raw horizon:** "nearest telemetry ≤ ts" becomes the last complete 15-min rollup bucket ending ≤ ts (the bucket _containing_ ts would include data after ts), flagged `resolution: '15m'`. Without this, playback of day −21 would find no telemetry at all.
  - **Writes are queued per tick.** Ingest classifies and applies in-order frames immediately, and queues the DB writes. The tick commits the queue in one transaction, where `info.changes` decides late vs duplicate for seq ≤ lastApplied. On a DB error the transaction rolls back, `persistOk = false`, and the queue is retried next tick (§8).
- (§3.1, §3.2, §4.5, §4.6, §6.3–6.5, §7.2, P5)

## 28 Nov 2026: P5 implementation notes (AI choices, for review)

- **Rollup count.** Frames are stamped at step end, so the seed covers (t0−30 d, t0] and the frame at t0 sits in the open bucket. [revised 28 Nov on review] The count is 2,880 when t0 is on minute 14/29/44/59 and 2,881 otherwise (the first bucket then partial: 14 frames for a quarter-hour t0). The literal count assertion is replaced by invariants, tested at t0 on a quarter-hour (2,881; first n 14, open n 1) and on minute 14 (2,880; first n 15, open n 841 at 1-s frames): buckets contiguous; Σ n = 46,740 = frames through the core; the t0 frame in the open bucket; the first live frame has ts = t0 + 60 s and seq = 46,741, with one row at t0 (no PK collision).
- **P4 ageing test input changed, expected value unchanged.** See (e) above for the hand calculation, the split-out gap test and the mutations.
- **Rollup `quality`** = bitwise OR of the stored rows' quality bits.
- **HI change-trigger during the seed** is checked on the 15-min grid only (the per-tick band/restricted trigger runs from the first live tick). Seeded HI rows = 2,880 grid points.
- **Core performance:** PD ratio uses a running sum (compacted every 4,096 samples); stale thresholds are cached per speed; history arrays are trimmed in batches of 512. Behaviour unchanged (domain tests unchanged).
- **`apps/server/vitest.config.ts`: `fileParallelism: false`.** The P4 30-day perf test and the seed budget test were timing-sensitive under parallel files.
- **Dev runner without new deps:** `node --experimental-transform-types` plus a 10-line resolve hook (`scripts/ts-resolve.mjs`, `.js` → `.ts`). Rejected: adding `tsx` (not in the fixed stack).
- (§3.2, §6.3, §6.4, P5)

## 28 Nov 2026: seed budget relaxed to 1.5 s (user decision)

- **Measured:** best of 3 warm 1,077–1,093 ms in repeated runs (some runs < 1,000 ms), cold 1,280–1,900 ms. Breakdown: simulator ~78 ms, zod ~140 ms, twin core ~400 ms (alarm evaluation ~150–190 ms), HI snapshots ~70–120 ms, rollup-tier commit ~90 ms.
- **Chosen:** `seed.relaxedBudgetMs` 1,000 → **1,500**, still with the logged reason. History is never cut.
- **Rejected:** optimising the alarm hot path or skipping zod during the seed (≈ ½ day, schedule risk); cutting alarm history (forbidden, breaks day −21 playback).
- (§3.2, P5)

## 28 Nov 2026: P6 spec decisions (user decisions on the P6 findings)

All are **user decisions** on the AI's P6 findings unless marked "AI choice, for review". Architecture §6.4, §6.5, §9.3 and §9.5 and `config/tx-01.json` are tagged [revised 28 Nov].

- **1) `ageing.eq24h_h` [D].** The server didn't send it although §6.5 lists it, and the core's 3,600-frame history is only 1 h at ×1.
  - **Chosen:** `eq24h_h` = lol_h now − reference, where reference = lol_h of the last raw row ≤ (latest 15-min grid point − 24 h), else `lol_h_end` of the last complete rollup bucket ending ≤ that time. Only the reference lookup is cached per grid interval; the subtraction is live. `null` without history. In `tick` and `/state`.
- **2) PD block.** `pd: { rho, baselinePc, mean1hPc = ρ·baseline, confirmedByH2 }` in `tick` and `/state`.
  - **PD history (changed by the user):** buckets ≥ 15 m read `telemetry_15m`, which has no PD average, so plotting a max against the 2×/5× limits would show crossings with no alarm. The 24 h window is always inside the raw horizon, so it is fetched at 1-m buckets (≤ 1,440 points; raw buckets do carry `avg`) and aggregated to 1-h means of max pC by a pure, tested function in the web app. Series label "max pC, 1-h mean". Cross-check: the latest rolling-hour value ≈ the core's `mean1hPc`.
- **3) One DGA shape everywhere.** REST field names plus `episode` and `duvalUngatedZone`, for `GET /dga`, `/playback/state`, SSE `dga` and `lastDga`. Live payloads are built from the same `dgaRow` that ingest persists (`apps/server/src/payloads.ts`). From the DB, `episode` is null (not persisted) and `duvalUngatedZone` is re-derived from the stored cumulative percentages.
  - **Tests changed:** none. No existing test asserted the old SSE/state DGA JSON (the P4 tests assert the core's internal `DgaApplied`, which is unchanged). New: `apps/server/test/p6/contract.test.ts`.
  - **Trajectory:** the trailing run of non-null `duvalIncremental` points from `GET /dga` over 30 d, plus live `dga` events appended.
- **4) `/asset` sources.** `main.ts` passes `loadConfig().sources` into `createServer`; `/asset` returns `sources: { [path]: src }` (`{}` when none were passed).
- **5) Time zone.** New config key `assumptions.site.timeZone: "Asia/Kolkata"` (string, zod-validated). The UI formats SIM timestamps with `Intl.DateTimeFormat({ timeZone })`. Test: at 2026-11-28T12:00Z the zone's offset = `utcOffsetMin` = 330.
- **6) `/state` = `snapshot`.** One builder for both, now also carrying `forecast`, `pd` and `ageing.eq24h_h`. Test: the snapshot data deep-equals `GET /state` taken with no tick in between.
- **7) Dependencies.** React 18.3.1, react-dom, `@types/react(-dom)` 18, ECharts 6 (imported from `echarts/core` with only the charts/components used), Zustand 5, `vite` pinned to the exact version vitest already resolves (one copy in the lockfile), and `@vitejs/plugin-react` (accepted as the standard Vite React plugin). No jsdom or `@testing-library/*`: the web tests cover pure modules, and the SSE controller takes an `EventSource` factory.
- **Live chart window.** On mount, range change or `resync`: fetch `/telemetry` for [simNow − R, simNow] (maxPoints 1,500). 1 h / 24 h: append ring-buffer ticks newer than the last bucket (`latest` + `span` as min/max) and trim to the window. 7 d / 30 d: no raw ticks mixed into aggregated series; refetch when sim time has moved one `bucketMs`, at most once per 5 wall-s. The 3,600-point ring is a store-level tail.
- **Schematic mapping.** As written into §9.5 (DGA thermal = `DGA.STATUS`/`DGA.RATE.*` while the gated zone is T1/T2/T3; worst severity wins; `LOAD.OVER` only colours the load KPI border). Rule id corrected to `SENSOR.hotspot_fo_c`. **Reversed 28 Nov** (see "P6 rule-id correction reversed"): the rule id is `SENSOR.hotspot_fo`.
- **zod in the bundle:** accepted (the domain index re-exports `config.ts`), no subpath exports.
- **Domain in the browser:** no change needed; `@twin/domain` has no Node imports (the file read is in `apps/server/src/main.ts`).
- **AI choices, for review:**
  - **Dev proxy:** Vite proxies `/api` to `http://localhost:3000`; the SSE route has no compression and http-proxy streams, verified with `curl -N` through the Vite port.
  - **Watchdog + backoff:** RECONNECTING when no message (event or heartbeat) for 5 s, or on `onerror`; the live timestamp freezes. The client closes the stream and reopens with `?since=<lastId>` with backoff 1 s, 2 s, 5 s (then 5 s). Ticks are sent at 1 Hz while paused, so the watchdog needs no pause exception.
  - **Scenario events:** their `kind` differs by origin (`scheduled`/`cleared` from the API, `start`/`end` from the tick), so any `scenario` event refetches `/state` and replaces `scenarios`.
  - **Resync:** clears the ring buffers and live state first, then refetches `/asset` (t0 changes on restart), `/state` and the visible history.
  - **RUL** is computed in the browser with the domain's `rulNominalYears(lol_h)`.
- (§6.4, §6.5, §9.3, §9.5, config, P6)

## 28 Nov 2026: P6 implementation notes (AI choices, for review) and one spec conflict

- **Spec conflict for review (not resolved by the AI)** [resolved 28 Nov by user decision, see "P6 threshold lines" below]: §9.5 specifies the hot-spot threshold `markLine`s as 110 amber, 120 red, 140 red (thicker), and the PD 2×/5× lines follow the same rule. The P6 criterion "colour-by-exception audit" says the healthy screen shows no red or amber anywhere. Both cannot hold. **Implemented: §9.5 as written** (threshold lines coloured, everything else neutral when healthy). Options: (a) keep, and reword the audit to "no red or amber except threshold reference lines"; (b) draw thresholds in neutral greys with distinct dash patterns and colour a line only once it is crossed.
- **Duval hollow cumulative marker** is drawn only when that point is evaluated (`duvalCumulative.evaluated`). A healthy background classifies as T2 (§4.4), and a marker in T2 under a "Not evaluated" banner still reads as a diagnosis. The trajectory and the latest incremental point follow §9.5 unchanged.
- **Schematic colouring** uses every open instance (`state <> 'NORMAL'`, so RTN_UNACK too) as written into §9.5; info alerts are neutral. Severity order critical > alarm > warning > sensor.
- **Stale display:** values are greyed with "stale since hh:mm" while the stream is not live (since = the frozen SIM time) or while `COMMS.STALE.*` is active (since = its raise time).
- **Hot-spot chart:** the min/max band is drawn for buckets ≥ 1 min on the 24 h / 7 d / 30 d tabs. The residual area (measured − model, stacked on the model) appears only while `COOL.RESIDUAL` is ACTIVE (not RTN_UNACK). Scenario flags come from `GET /events` in the window plus the store's active scenarios. Threshold labels read `value °C · standardRef.id [C|D]` from the rule's `standardRef.confidence`.
- **Hot-spot KPI tile** added beside the three §9.4 tiles (FO value, `model` tag when the FO probe's `SENSOR.hotspot_fo` is open (was `_c`, reversed 28 Nov) and the model value is shown). Loss of life and RUL carry `Check` because `ageing.normalLifeH` is src `check` (from `/asset` sources).
- **PD panel** refetches the 24 h raw window when the sim hour changes (≥ 5 wall-s apart). The panel shows the rolling hour from history next to the core's `mean1hPc` (the decision's cross-check, visible on screen; 21 vs 21 pC and 22 vs 21 pC in the local runs).
- **Watchdog trigger:** heartbeat comments never reach EventSource handlers, so the 5 s watchdog relies on the 1 Hz ticks (sent while paused too). Measured locally: RECONNECTING 3.9 s after the server was killed.
- **Web tests** run in the Node environment against pure modules; Node 22's global `Event`/`MessageEvent` back the fake EventSource. No jsdom.
- **Bundle:** one 830 kB chunk (275 kB gzip: React, ECharts core with Line/Bar, zod via the domain index). `chunkSizeWarningLimit` raised to 1,200 kB rather than code-splitting a single-page console.
- **Simulator drawer and playback** exist as labelled placeholders (button, Esc/`L` keys, banner with Return to Live); their content is P7.
- (§9.5, P6)

## 28 Nov 2026: P6 threshold lines: neutral, coloured by the active alarm (user decision)

- **Conflict:** §9.5 coloured the threshold lines (110 amber, 120/140 red) while the P6 audit allows no amber or red on a healthy screen.
- **Chosen:** all limit lines neutral when healthy, distinguished by style and weight, not hue: 98 °C grey dotted (V = 1 reference, never coloured), 110 grey dashed, 120 grey solid, 140 grey solid and thicker; labels `--text-muted` with value and source. Only the line whose level matches the **current severity of the active instance** of its rule is coloured (warning → 110 `--warn`, alarm → 120 `--crit`, critical → 140 `--crit`; label in the matching `-fg`). "Active" = ACTIVE_UNACK or ACTIVE_ACK; RTN_UNACK and NORMAL are grey. The same rule covers the PD 2×/5× lines (PD.LEVEL) and any other limit line.
- **Driven by the alarm, not the value:** the chart reads the store's active alarm, never measured-vs-limit, so it agrees with the engine's on-delay and deadband. Seen live: FO 120.4 °C with THERM.HS still at warning (alarm on-delay running) → only 110 amber, 120 grey; after escalation → 120 red, 110 grey.
- **Rejected:** colouring by crossing (disagrees with the alarm engine during on-delays and inside deadbands); keeping §9.5 and exempting threshold lines from the audit.
- **Implementation:** pure `thresholdStyles(rule, activeAlarms, opts?)` in `apps/web/src/thresholds.ts`; tests first in `apps/web/test/thresholds.test.ts` (10 tests). Mutation check, all killed: colour every rung when any instance is active (5 failures), RTN_UNACK counted as active (1), critical not thicker (6), info rung coloured (1). The PD baseline line also moved from `--offline` to neutral `--text-muted` (slate is a status colour).
- **The colour-by-exception audit now holds with no exemptions.**
- **AI choices approved:** the hollow Duval cumulative point only once evaluated; the hot-spot KPI tile (checked: all four tiles fit Band 1's 4 columns at 1280 px, one line each, no overflow); the P7 placeholders; `tokens.css` excluded from Prettier.
- (§9.5, §9.7, P6)

## 28 Nov 2026: P7 spec decisions (user decisions on the P7 findings)

All are **user decisions** on the AI's 16 P7 findings. Architecture §6.4, §6.5, §9.5 and §9.6 and the plan's P7 section are tagged [revised 28 Nov, P7].

- **1) Ack 409.** A 409 means "already acked" or "closed", and the server changed nothing.
  - **Chosen:** optimistic apply; a 409 does **not** roll back. It refetches `GET /alarms?state=active` and replaces that row, or drops it when it is no longer listed (closed), with the notice "Already acknowledged or closed". A 500 or network error rolls back to the previous instance.
  - The POST body is applied only while the ack is still pending. An SSE `alarm` event clears the pending entry first, so a late POST body never overwrites a newer SSE escalation.
  - **Rejected:** rolling back on 409 (the plan's first wording), because it would show an UNACK the server doesn't have.
  - **Tests:** both orders (POST first, SSE first, plus a later escalation), 409 then refetch, 409 for a closed alarm (row dropped), 500 rollback, 500 after the SSE confirmation (nothing to roll back).
- **2) Banner counter, per transition.** It counts every live `alarm` event that is a new instance (retrospective included) or an escalation: severity rank up, or a move to ACTIVE_UNACK from another state (escalation re-arm, REACTIVATE). Acks, RTN, de-escalations and clears don't count. A missed escalation is what the banner exists to show. The counter resets on entering playback and on returning to Live. A `resync` during playback shows "n+ … · live view resynced". The banner text reads "n new live **alarms**" (§9.5 wording, plan corrected).
- **3) Return to Live.** The SSE stream stays open during playback and live state keeps updating the store. Return to Live only switches the view, with no refetch unless a resync happened (the `historyEpoch` bump handles that). §6.5 no longer lists "returning from playback" as a manual reconnect.
- **4) Playback coverage.** The server adds `fan_cmd` to the playback telemetry (raw rows; null in rollups) and `raisedAt`, `retrospective` and `value` (the latest event value ≤ at) to each playback alarm, with no explanation (the stored one is the latest and would leak later values). Panels with nothing reconstructed say so: forecast, the 24 h LoL equivalent, PD ρ/baseline/H₂ (so no PD limit lines), the fan state before the raw horizon, and the PD chart before the raw horizon. LoL %, RUL and DP are computed in the browser from `lol_h` with the domain functions.
  - **Changed by the user:** the tile's main value is the **bucket avg** (the series the chart draws), with the bucket max on the secondary line ("15-min max"). **Rejected:** max as the main value, because it shows a peak as if it were the state at `at`.
  - **Measured:** day −21 19:30 local gives a 15-min avg of **143.68 °C** (max 145.37) on the test seed and 141.82 °C (max 143.31) on the local run, so the ~120+ °C criterion holds with the avg.
- **5) Charts in playback.** The range tab's window **ends** at `at`, with the cursor at the right edge and the label "15-min rollup (before raw horizon)" when the window starts before t0 − 24 h. **Rejected:** a window centred on `at`, because its right half would show data from after the moment being viewed.
- **6) Pacing.** 150 ms trailing debounce for drags. Latest request wins: older requests are aborted and stale responses dropped. Play ▶ (1 sim-h per wall-s) bypasses the debounce and waits for both the step timer and the previous response. It stops at the live edge. **Test:** a slow older response can't overwrite a newer one.
- **7) Drawer state.** New `GET /sim/chaos`, the same shape as the POST response. Ingest counters are polled from `/stats/ingest` every 1 wall-s while the drawer is open.
- **8) Scenario cards.** Ranges and defaults come from `/asset` (`sim.scenarios`). Only the config key per type and the unit labels live in the UI. OVERLOAD hours are converted to `durationMin` in one place. A 409 shows in the card. The outage note says "run at ×60".
- **9) Recommendation action.** The label and payload come only from `explanation.recommendation.action`. A confirm popover states what is sent and that it is logged. The action shows on the scrubber from `/events`.
- **10) Ack and actions are live-only** in playback (disabled with a hint).
- **11) History tab disabled in playback** ("History is live-only"): its states and acks are current, so they would leak.
- **12) Scrubber.**
  - Entry at live now − 1 h; presets 24 h / 7 d / 30 d.
  - Markers: alarm raises (critical/alarm red, warning amber, info skipped); scenario flags; action ticks.
  - **Changed by the user:** a native `<input type="range">` (slider semantics) with ←/→ 1 min, PageUp/PageDown 1 h, Home/End. A marker click or Enter jumps to its ts. A "Go to" datetime field in the site zone sets `at` exactly. On the 30 d preset one pixel is about 40 sim-min, so day −21 19:30 can't be hit by dragging.
- **13) `aria-live`** moved from the top-bar badge to Band 3's active-alarm count.
- **14) `/events`** stays snake_case DB rows, now fully typed in the web app (`markers.ts`).
- **15) "Active at ts" by `(ts, id)`** (changed by the user from "no change"): `ROW_NUMBER() OVER (PARTITION BY alarm_id ORDER BY ts DESC, id DESC)`. It is correct by construction because retrospective flush events carry past sim timestamps. **Test:** two events inserted with ids out of ts order; the `max(id)` mutation fails it.
- **16) Budget.** No cuts; the work goes past the 1.0 h plan budget.
- **A1) Global keys vs inputs.** `L` and `Esc` don't fire in text-entry fields, and `Esc` in the confirm popover closes only the popover. Pure `keymap.ts`, tested.
- **A2) Drawer focus.** Opening the drawer focuses its heading. Esc or Close returns focus to the "Simulator controls" button. It is non-modal, so there is no focus trap.
- **A3) Indicator.** PLAYBACK (`--warn`) shows while the stream is live underneath. RECONNECTING wins if the stream drops.
- (§6.4, §6.5, §9.5, §9.6, P7)

## 28 Nov 2026: P7 implementation notes (AI choices, for review)

- **Text-entry rule (A1).** "Input" means a text-entry input. Range, checkbox, radio and button inputs don't block `L`/`Esc`, so `L` still returns to Live while the scrubber (a range input) has focus. **Rejected:** blocking every `<input>`, because then `L` would not work on the scrubber, where it is most likely to be pressed. Severity and duration fields are number inputs, so they block.
- **Sensor alarm markers.** `sensor`-severity raises are drawn as slate ticks (not skipped like info), because a probe fault is something the operator should be able to find on the timeline.
- **Severity rank** (sort and banner): critical > alarm > warning > sensor > info. The server's `/alarms` sort ranks sensor 0 (below info); the client sort puts it above info. Both agree on the asset severities.
- **One view selector.** `view.ts` `selectView(store, asset)` feeds every panel, either live or reconstructed and never mixed. In playback it returns `loading` with every value null until the first `/playback/state` arrives (tested: no live value leaks). The panels keep their live history state separately, so Return to Live needs no refetch.
- **PD chart in playback** is drawn only when the **whole** 24 h window ending at `at` is inside the raw horizon. A window that only partly overlaps the rollup tier would be served at 15-min buckets with no PD average.
- **COMMS.STALE in playback.** A COMMS.STALE active at `at` still greys the KPI values ("stale since" its raise time). The live connection state never greys a playback view.
- **Optimistic ack of RTN_UNACK** removes the row at once, because the server's ACK_RTN closes it. The previous instance is kept for rollback.
- **Markers refresh.** A store `eventsEpoch` is bumped on live `alarm`, `scenario` and `action` events. The scrubber refetches `/events` for its range on a preset change or an epoch change, at most every 2 wall-s.
- **History tab** fetches `/alarms?state=all` from the history start (t0 + the earliest seed tier, t0 − 30 d) and refetches when the live alarm set changes, at most every 2 wall-s.
- **Drawer DERATE target** is a free field validated by the server (targetPu ∈ (0, 2.0], DECISIONS 28 Nov P4). There is no UI default, to avoid a magic number. The recommended target is offered on the alarm row instead.
- **The outage hint is neutral text**, not amber, because it is a demo hint and not an asset status (colour by exception).
- **Pacer `onPlayingChange`** callback was added so the ▶/❚❚ button updates when play stops itself at the live edge.
- **Own test fix before implementation:** the first preset test expected the 30 d range of a now = t0 + 2 d to start at t0 − 30 d. It starts at now − 30 d, so no clamp applies. The expectation was corrected and a real clamp case added. This was not an architecture value.
- **Mutation check:** 23 mutations, all killed. The first run let "409 rolls back" survive (the refetch overwrote the row either way). The 409 test now asserts no rollback before the refetch.
- **Spec conflict found (pre-P7), resolved 28 Nov by option (a)**, see "P6 rule-id correction reversed": the engine's sensor rule id is `SENSOR.hotspot_fo`, built as `SENSOR.${name}` over `quality.temperatureChannels` = `["hotspot_fo", "top_oil", "ambient"]`. §9.5, the P6 decision "Rule id corrected to `SENSOR.hotspot_fo_c`", `schematic.ts` and `schematic.test.ts` use `SENSOR.hotspot_fo_c`. So the FO-probe region never colours and the hot-spot KPI's `model` fallback never triggers on a real sensor fault. Seen in the P7 run: the seeded day −21 overload shows `SENSOR.hotspot_fo` RTN_UNACK at 19:30, and a live OVERLOAD 1.5 pu at ×3600 raised it again (the quality rule reacting to the fast hot-spot rise). Options: (a) the web and §9.5 use `SENSOR.hotspot_fo`; (b) rename the quality channels to the `_c` channel names. Left as is in the P7 commit; fixed in a separate commit.
- (§9.5, §9.6, P7)

## 28 Nov 2026: P6 rule-id correction reversed (user decision)

The P6 decision "Rule id corrected to `SENSOR.hotspot_fo_c`" picked the telemetry **channel** name, not the **rule** id. The engine raises `SENSOR.${name}` over `quality.temperatureChannels` = `["hotspot_fo", "top_oil", "ambient"]`, so the id is `SENSOR.hotspot_fo` in the engine, the config catalogue and §5. With `_c` in the web, the FO-probe region never coloured and the hot-spot tile never fell back to the model on a real probe fault.

- **Chosen:** (a) the web and §9.5 use `SENSOR.hotspot_fo`. §9.5 tagged `[revised 28 Nov]`.
- **Rejected:** (b) renaming the quality channels to the `_c` channel names. It changes rule ids across the domain and server tests and the seeded alarm rows, for no gain.
- **Code:** every rule id the web maps now lives in one module, `apps/web/src/ruleIds.ts` (`RULE`, `RULE_PREFIX`), used by `schematic.ts` (regions, DGA thermal, load KPI border, FO probe → tile model fallback), `KpiTiles.tsx` (COMMS.STALE), `HotSpotChart.tsx` (THERM.HS, COOL.RESIDUAL) and `PdPanel.tsx` (PD.LEVEL). The SENSOR_STUCK scenario hint, `schematic.test.ts` and the playback marker fixture use the corrected id.
- **Guard test (written first):** `apps/web/test/ruleIds.test.ts` checks that every `RULE` id is in `buildRuleDefs(config)`, every `RULE_PREFIX` matches a catalogue id, every schematic region is reachable from a catalogue id, `SENSOR.<FO channel>` colours the FO probe, and the threshold-line rules (THERM.HS, PD.LEVEL) have a ladder with setpoints. On the old code it failed 3 tests (RULE.sensorFo, region reachability, FO probe); green after the fix.
- **End to end (×60, built SPA):** SENSOR_STUCK injected; `SENSOR.hotspot_fo` (sensor, ACTIVE_UNACK, not retrospective) raised about 36 wall-s later. FO probe filled and stroked `var(--offline)` (slate), title "Fibre-optic hot-spot probe (sensor) · 57.8 °C"; hot-spot tile showed the model value (52.2 °C) with the `model` tag while the frozen FO read 57.8 °C; HI 93.1 Very Good with RESTRICTED; `/alarms?state=active` held only the sensor alarm (no asset alarm).
- **Also accepted (P7 AI choice):** `L`/`Esc` pass through on range, checkbox, radio and button inputs, so `L` with the scrubber focused returns to Live.
- (§5, §9.5)

## 29 Nov 2026: P8 spec decisions (user decisions on the P8 findings)

All are **user decisions** on the AI's P8 audit (findings a–k). Architecture §8 and §10 are tagged [revised 29 Nov].

- **a) Production runtime: compiled JS.** `@twin/domain` exports `{ "@twin/source": "./src/index.ts", "default": "./dist/index.js" }`. The condition is set in tsc (`customConditions`, `tsconfig.base.json`), in Vite and every vitest config (`resolve.conditions` and `ssr.resolve.conditions`, prepended to Vite's defaults) and in the dev runner (`--conditions=@twin/source`). Production Node sets no condition and gets `dist`. `tsconfig.build.json` per package (rootDir `src`, outDir `dist`, tests excluded). Root `build` = domain → web → server.
  - **Rejected:** type-stripping in production. Parameter properties (`sim/rng.ts`, `hi.ts`) need the experimental `--experimental-transform-types` plus the resolve hook; at 0.1 CPU it cost ~23 s more startup and ~44 MB more RSS.
  - **Evidence:** with no domain `dist` on disk, domain and server tests and `vite build` pass; the web bundle hash is unchanged (`index-BGZXpOu6.js`), so the web still bundles the domain source.
- **b) Data directory.** `main.ts` calls `ensureDbDir` (`mkdirSync(dirname(dbPath), { recursive: true })`). The image sets `DB_PATH=/app/data/twin.db`, `/app/data` owned by `node`. Test: `apps/server/test/p8/boot.test.ts` (nested missing dir created and the DB opens; without it better-sqlite3 throws "directory does not exist").
- **c) `SEED` / `DEFAULT_SPEED`** are zod-validated env overrides of `sim.clock.seed` / `sim.clock.defaultSpeed`, each logged at boot; a bad value throws `BootEnvError` and boot fails. Tests in `p8/boot.test.ts`.
- **d) Time zone: no change.** No process-local time in the server or domain; the sim uses `assumptions.site.utcOffsetMin`, the UI `Intl` with an explicit zone. **The `TZ` check is valid only on Linux:** Node on Windows ignored `TZ` (it reported `Asia/Calcutta` under `TZ=America/New_York`). In `node:22-slim`, UTC and America/New_York both pass; the one New York failure was the seed-perf timeout (f), which fails the same way under UTC.
- **e) `npm ci --ignore-scripts`** in Docker and CI, then a smoke step that opens an in-memory better-sqlite3 DB and fails the build if it can't. Reason: better-sqlite3 13 ships N-API prebuilds and sets `"gypfile": false`, but `npm ci` ignores that and runs `node-gyp rebuild` (reproduced in an empty project with npm 10.9.9 and 11.6.2; plain `npm i` honours it). The only other install script in the lockfile is `fsevents` (macOS). The 11 untracked compiled `packages/domain/test/*.js` files were deleted (they made the local domain suite run twice: 720 vs 360 tests) and `.gitignore` now ignores `packages/*/test/**/*.js` and `apps/*/test/**/*.js`. README: Node 22 is the tested version.
- **f) Timing tests: A + B.**
  - **A:** `seed-perf.test.ts` has an explicit 30 s **harness** timeout. Four seeds in one test exceeded vitest's default 5 s on Linux (7 of 7 isolated runs: `TestTimeoutError` while best was 1.01–1.29 s, under the 1.5 s budget). The budget is unchanged.
  - **B:** `npm run test:perf` (`apps/server/vitest.perf.config.ts`) runs `test/perf/seed-perf.test.ts` and `test/perf/plant-30d.test.ts`; `npm test` and CI exclude `test/perf/**`. Functional checks stay in the normal suite: 46,740 frames and the THERM.HS history were already in `p5/seed.test.ts`; new there: the budget-note rule (a note exactly when `seed_ms` > `seed.budgetMs`, naming the budget); new in `sim/simulator.test.ts`: 30 sim-days at 60 s → 43,920 frames, untimed.
  - **Numbers:** Windows (Node 24): seed best **870.8 ms** (cold 1,161.5), plant 30 d warm best **57.8 ms**. Linux `node:22-slim`: seed best **1,123.4 ms** (cold 1,579.3), plant **69.7 ms**.
  - **Rejected:** C, a CI-only budget (an invented number); D, flaky CI.
- **g) Slow cold start accepted (option 1) + time-boxed V8 flags (option 3).** Option 2 (listen first, chunked seed, 503 while seeding) was the fallback only if the Render deploy failed on the slow port open; it didn't. Rejected: a paid instance.
  - **V8 flags, 15-min time box, not kept.** At `--cpus=0.1 --memory=512m`: baseline (n = 5) `/healthz` 200 in 98.6–119.4 s, `seed_ms` 80–99 s, peak RSS ~142 MB; `--single-threaded --max-semi-space-size=32` (n = 4) 86.1–97.7 s, `seed_ms` 66–76 s, RSS ~209 MB, and ×60 over 2 min +2 overruns with 114 sim-min advanced (baseline +1, 119). `--max-semi-space-size=32` alone: 92.6 s, RSS 218 MB (n = 1). `--single-threaded-gc` alone: 99.3 s (no gain). About 15 % faster boot for +67 MB RSS and slightly worse ticks is not a clear improvement.
  - **Render itself:** `seedMs` **17,610** on the first deploy, 18,482 and 15,506 on two later cold boots: about 5× faster than the emulation. Render deploy log of `e913044` (29 Nov, 07:33:57Z): **75.2 s** from clone to "Your service is live". Docker build 24.5 s plus 19.0 s cache export, then ~7.6 s to the first app log line, `seed_ms` 18,074, listening on Render's `PORT=10000`, and **live 1.7 s later**: the health check on `/api/v1/healthz` passed (Render marks a service live only after it does; the log has no separate health-check line). The `SEED` / `DEFAULT_SPEED` overrides are logged even when unchanged (42 → 42, 60 → 60). This was a later deploy of the same commit, not the very first one: the first deploy, which the first smoke run hit, reported `seedMs` 17,610.
- **h) No client keep-alive and no external uptime monitor** (user decision, 29 Nov; replaces the earlier plan for an external monitor). The measured cold start (**43.8 s**: `twin-check coldstart`, 16 min with no requests, then first request → `/healthz` 200; `uptimeS` 25 confirms a fresh boot) is acceptable and the demo video covers it. **Rejected:** an external pinger, which keeps the service up 24/7 for ~744 of the 750 free hours a month, for little gain. Does an open SSE stream alone keep the service awake? **No** (`tools/p8/twin-check.mjs sseidle`, 17 min, no other traffic): Render cut the stream at exactly 900 s (60 heartbeats) and spun the service down; the next `/healthz` came from a fresh process (`uptimeS` 231 → 21) after 43.2 s. Heartbeats are outbound and don't count. README: an idle dashboard may be spun down, shows RECONNECTING, re-seeds and recovers through `resync`.
- **k) API 404 and §8.** The SPA fallback is `^(?!\/api(\/|$))`, and an `/api` JSON 404 handler sits after the `/api/v1` router, so `/api`, `/api/` and unknown `/api/...` paths get `{ error: { code: 'NOT_FOUND' } }`. Test: `p8/spa.test.ts`. §8's "~60 s" is replaced with the measured Render figure [revised 29 Nov].
- (§8, §10, P8)

## 29 Nov 2026: P8 implementation notes (AI choices, for review)

- **Three-stage Dockerfile.** `build` (full `npm ci --ignore-scripts` + smoke, then build), `deps` (`npm ci --omit=dev --ignore-scripts --workspace apps/server` + smoke), `runtime` (deps + the three `dist` folders + `config`). The deps stage keeps React/ECharts and dev tools out of the runtime image. Image 392 MB = 329 MB `node:22-slim` + 63 MB (node_modules 43 MB, web `dist` 5.2 MB incl. source maps). Runs as `node` (uid 1000), `CMD ["node", "apps/server/dist/main.js"]`.
- **`SEED` range:** decimal digits only, 0 … 2³² − 1 (the mulberry32 seed range); empty = unset. `DEFAULT_SPEED` must be one of `sim.clock.speeds`.
- **CI Docker job does more than build:** it boots the image, runs `twin-check.mjs smoke` (routes, 404s, SSE headers, snapshot, 1 Hz ticks, heartbeats) and checks that `docker stop` exits 0. The concurrency group `ci-<ref>` cancels superseded runs. First run on `main` green (both jobs ~70 s).
- **`render.yaml`:** `autoDeploy: true` (not the newer `autoDeployTrigger`), `dockerContext: .`, env `SEED`, `DEFAULT_SPEED`, `LOG_LEVEL`, `DB_PATH`; `PORT` left to Render.
- **Check tooling** (`tools/p8/`): `twin-check.mjs` (`smoke`, `clean`, `stream`, `overruns`, `arcing`, `coldstart`, `sseidle`, `wait`) and `container-check.sh` (local container incl. `--cpus` / `--memory`, peak RSS, `docker stop` timing).
- **ARCING smoke precondition (own mistake, caught):** the first deployed run "passed" in 0.2 s on an existing DGA.C2H2 alarm raised by a THERMAL_FAULT left running from the UI. The check now refuses to run while DGA.C2H2 is open and only accepts an alarm raised after the injection's sim time.
- **`clean` check:** an "unexpected" open alarm is any severity other than info (normal operation raises info alerts on ~1 in 4 seeds over 3 days, P4 sweep).
- **Cloudflare in front of Render** strips `X-Accel-Buffering`; ticks still arrive at 1 Hz unbuffered and nothing is compressed (`Cache-Control: no-transform`), so nothing was changed.
- **`test:perf` sets `silent: false`:** vitest hid `console.info` output in non-TTY runs, and the suite exists to print the numbers.
- **Seven working-copy CRLF files** (`apps/server/src/sim/*`, LF in git) were restored from the index; no content change.
- **`process.exitCode` in `twin-check.mjs`:** `process.exit` with open undici sockets hit a libuv assertion on Node 24 / Windows.
- (§10, P8)

## 29 Nov 2026: P9 documentation decisions (user decisions on the P9 audit, findings a–q)

All are **user decisions** on the AI's P9 docs audit.

- **e) HI display precision fixed, not documented as a limitation.**
  - **Found:** `fmtHi` showed 0 decimals while the band is taken from the HI rounded to 1 decimal (28 Nov "Rounding before banding"). So 85.4 read "85 Very Good" (an HI of 85.0 is Good) and 30.4 read "30 Poor" (the capped 30.0 is Very Poor). The 28 Nov claim "the displayed number and the band never disagree" was false in the UI.
  - **Chosen:** `fmtHi` uses the domain's exported `HI_DECIMALS` (1), so display and band come from the same value. Commit `fix(web): HI display precision matches band`. Architecture §9.3 revised (HI `0.0`).
  - **Tests:** `apps/web/test/format.test.ts` (85.4 / 85.0, 30.4 / 30.0, and a 0–100 sweep where the displayed string bands the same as `presentHi`). Mutation: back to 0 decimals → 4 failures.
  - **Rejected:** a README limitation.
- **b) Seed budget wording.** "Boot ≤ 200 ms" (27 Nov tiered-seed entry, architecture §11 D6, plan calendar) is superseded by the 28 Nov 1.5 s budget. The current measurements are the 29 Nov P8 (f) numbers: best warm 870.8 ms Windows / 1,123.4 ms Linux, Render `seedMs` 15,506–18,482. The dated entries stay as history; only §11 D6 is tagged.
- **c) DGA noise wording.** Docs quote σ = 1.5 % with a 0.05 ppm C₂H₂ floor (the 28 Nov ±2σ reading). §4.4 tagged.
- **d) HI band edges.** Docs quote the upper-inclusive bands (Very Poor ≤ 30 … Very Good > 85), not the §4.7 overlapping ranges.
- **h) Verification labels.** Manual UI criteria are reported as "scripted", "seen in the demo", "AI-checked in the browser" or "hand-checked", never as plain "verified". The keyboard-only run is hand-checked by me. RECONNECTING → resync and badge contrast are AI-checked in the browser.
- **j) Overrule story.** No test is added for the +24 K figure. It is cited as a design-time re-simulation, not in the test suite (`tools/verify_thermal.py` doesn't model the rejected draft). **Answered 29 Nov:** I spotted the +24 K, so the fan-failure model is the primary story and the P5 held-substep ageing is the second example. The other AI_NOTE attributions were answered the same day: `verify_thermal.py`, the P1 and P4 mutation checks, the P2 decisions, the P6 hand checks and the P7 browser checks (in the demo recording) are mine; all four P4 findings were accepted as recommended.
- **k) Sources.** The Emerson benchmarks PDF now redirects to a site search: cited with "link moved; not re-verified". arXiv 2509.15933 is cited only for the restated IEC ageing equation, and arXiv 2410.15533 as "event joining", not "idempotent sinks".
- **l, m, n) Demo (from a local dry run, seed 42).**
  - **Three takes, each on a fresh boot:** healthy + cooling + outage + playback; thermal fault; arcing.
  - **Why separate takes:** after a thermal fault, `DGA.C2H2` is already active and Duval reads DT, so arcing loses its story.
  - **Where to record:** locally with `docker compose up --build`, not on the shared Render instance.
  - **Script values corrected from the dry run:** healthy HI 93.1 (not 96: the load factor scores 3 on that boot); a 20 ppm/day thermal fault ends at HI 72.2 Good (not Poor); the cooling derate figure follows live ambient (0.75 pu at 20.7 °C, 0.77 pu at 18 °C).
  - `docs/demo_runbook.md`.
- **HI flicker at the C₂H₂ L4 edge (found in the dry run; documented, not fixed).**
  - **Seen:** on day 5.0–5.4 of a 20 ppm/day THERMAL_FAULT (seed 42), the HI switched 72.2 ↔ 30 on consecutive DGA samples.
  - **Likely cause (read only, `hi.ts` `scoreDga`):** the DGA factor scores 0 when `gasBand('c2h2') === 4` (C₂H₂ > 3 ppm, `l4Above` exclusive) **and** `c2h2Rising` (slope > 0.25 ppm/day). The 28 Nov 0.25 ppm/day margin removed flicker on the slope half. The level half is a per-sample comparison with no hysteresis. With C₂H₂ at about 3 ppm and analyser σ = max(1.5 % · C, 0.05) ≈ 0.05 ppm, the band flips 4 ↔ 3 with noise. The score goes 0 ↔ 1, and the worst-case cap switches the HI 30 ↔ 72.2. The `DGA.C2H2` alarm is unaffected (6-sample off-delay).
  - **Options for later:** a deadband on the level (e.g. clear below 3 − 2σ), or require the band-4 condition on 2 consecutive samples.
  - **Chosen now:** README limitation. The demo stops the thermal fault before day 5.
- (§4.4, §4.7, §9.3, §11, P9)

## 29 Nov 2026: HMI Pass 1 (user decisions on the AI's live UI audit)

All are **user decisions** on the AI's audit of the deployed dashboard (1440×900 and 1280×800, six operating states). **Found:** Band 2 was 709 px tall, so the alarm band started at y = 1295 px (the arcing `DGA.C2H2` critical row at y ≈ 1353); the drawer reflowed the grid to ~1016 px and wrapped the range tabs; schematic strokes were 1.5:1 on white and the focus ring 1.8:1. Frontend only: no API, SSE or domain change.

- **Tokens (§9.2 revised).** Canvas `#F1F5F9`; panels white with a `--border-strong` (`#CBD5E1`) frame and 4 px radius; `--focus-ring` `#93C5FD` → `#2563EB` (1.8:1 → 5.2:1 on white). New `--chrome-*` set (`#0F172A` / `#1E293B` / `#F8FAFC` / `#94A3B8`, muted text 6.9:1) used only by the top bar, and `--bar-fill` / `--bar-track` for analog bars.
  - **Why:** faint card edges read as SaaS, not instrument frames; WCAG 1.4.11 needs ≥ 3:1 for the focus indicator.
- **Single-row dark command bar (§9.4 revised).** 48 px at ≥ 1280 px. Left: `TX-01`, nameplate strip from config (`132/33 kV · 60/100 MVA · ONAN/ONAF`), status pill, SIM clock. Right, visually subordinate ghost buttons: speed, pause, Playback, unack pill, Simulator (accessible name still "Simulator controls").
  - **Rejected:** keeping the two-row white bar (84 px, sim controls as prominent as the status).
- **Layout density (§9.4 revised).** Page padding 12/16 px and 12 px gutters (were 24 / 16); panel padding 12 px. Band 1 ≈ 292 px, Band 2 ≈ 415 px; at 1440×900 Band 3 starts at y = 791 and its first row is fully visible. Charts fill their panels (`flex: 1`; hot spot ≥ 290 px, PD ≥ 200 px). Duval capped at 215 px with the gate status in the title row and the legend in the triangle's empty corner; gas table 12 px. PD debug line ("rolling hour from history") removed.
- **KPI tiles 2×2 with analog bars.** Load (0–1.5 pu) and hot spot (20–160 °C) bars carry ticks from the alarm rule ladders (`LOAD.OVER` 1.0 / 1.3, `THERM.HS` 98 / 110 / 120 / 140); loss of life 0–100 %. Fill neutral `#475569`, coloured only while the rule has an ACTIVE instance (the 28 Nov threshold-line rule, `thresholds.ts`). The display scales are named constants in `apps/web/src/analog.ts` (display spans, not limits; the chart already used 150 °C / 1.5 pu spans inline).
- **HI panel.** Compact 160 px gauge; the five factor scores (§4.7, 0–4) as mini-bars: 4 and 3 neutral, 2 warn, 1 and 0 crit, no data slate (a healthy boot already has life = 3, so 3 must stay neutral). Principal finding as a callout; "weights illustrative · bands [C]" became a title tag. Tests: `apps/web/test/analog.test.ts`.
- **Drawer as overlay.** No `margin-right` below 1800 px; left border `--text-muted` and a subtle shadow. **Deviation from §9.1 ("no shadow")**, accepted so the overlay edge reads over a busy page.
- (§9.1, §9.2, §9.4, §9.5, HMI Pass 1)

## 29 Nov 2026: HMI Pass 2 (user decisions, continuing the UI audit)

All are **user decisions**. Frontend and this file only.

- **Schematic redraw (§9.5 revised).** Primary outlines `--offline` `#64748B` (4.76:1; was `#CBD5E1` 1.5:1), detail lines `--line-secondary` `#94A3B8` (coil turns, core frame, oil level: decorative detail, 2.6:1 accepted). Conservator with angled pipe and Buchholz relay, ribbed HV / LV bushing stacks; dashed = not monitored (conservator, Buchholz, bushings), stated in the title legend instead of a floating note. Core-and-coil windings, top-oil level line, radiator bank on top and bottom headers, fan with a `FANS ON/OFF` pill, FO probe on the HV coil and PD sensor on the tank wall. Abnormal regions: 2 px status stroke and a light tint, never opaque. Live callouts θo, θh (marked "model" when the FO probe is faulted), load and PD max pC. Native SVG `<title>` replaced by an HTML tooltip (hover and keyboard focus) with values, monitoring scope and the region's active alarms (`alarmsForRegion` in `schematic.ts`, same mapping as the colouring).
- **Hot-spot chart.** Centred legend, clear of the `°C` and `pu` axis names. Forecast readout: when the hot spot is already above 110 / 120 / 140 °C (by the reading, or minutes = 0) it reads "above X °C now" and lists only the higher limits, never "no limit crossing" (`forecastText.ts`; tests `apps/web/test/forecastText.test.ts`).
- **Duval.** Zone borders `#94A3B8`; white halo (`paint-order: stroke`) behind zone and vertex labels so trajectory points never hide them.
- **Alarm table.** Critical rows: 6 px `--crit` border and `--crit-bg` tint; alarm rows stay 3 px on white. Display-only copy hygiene on live and playback text (`degC` → `°C`, `<=` → `≤`, `>=` → `≥`) and a muted "(at raise)" after stored explanations. A summary with no value gets the alarm's value; for `DGA.C2H2` against config `dga.c2h2Rule` ("27.8 ppm (> 3 ppm critical or ≥ 1 ppm step)"). Tests: `apps/web/test/alarmText.test.ts`. Confirm popover now sits in the detail cell's flow with a `#64748B` border and 8 px margin, so it never covers the next row. Disabled segment buttons (History in playback) are muted, 50 % opacity, `not-allowed`.
- **Mode clarity (§9.5 revised).** With `COMMS.STALE.*` active on a connected stream the pill reads "LIVE · FIELD DATA STALE" (slate). Precedence: RECONNECTING > PLAYBACK > FIELD DATA STALE > LIVE. In playback the top-bar clock shows "VIEWING <ts> SIM" on the playback tint and the speed / pause buttons are disabled (they drive the live clock). The scrubber is docked `position: sticky; bottom: 0` below the page (white, 1 px `#CBD5E1` top border), not inside Band 3 (**deviation from the §9.4 diagram**); markers 6×20 px (were 4×16).
- **Fixes found in browser verification.** (1) Band 2 chart boxes get `contain: size`. ECharts writes a fixed px height on its inner div, so a transient during a fault could grow Band 2 (415 → 455 px) with no way back, pushing Band 3 down. (2) `DGA.STATUS` text already states "3 status", so the value is no longer appended a second time (`hasValue` treats `status` as a unit).
- (§9.4, §9.5, HMI Pass 2)

## 29 Nov 2026: HMI Pass 3 (user decision: hot-spot chart series)

A **user decision**, made before the demo recording. Frontend and this file only.

- **Hot-spot series (§9.5 revised).** Measured FO solid `--text-primary` at **2 px** (was 1.5). IEC model dashed `[5, 4]` at 1.75 px in a new non-status token `--trend-model` `#0284C7` (was `--text-muted`). Load solid 1.25 px `--line-secondary` `#94A3B8` with a 10 % area, labelled `Load (pu · right)`. Legend icons are `path://` shapes that match each stroke (solid bar, three dashes, shaded swatch) instead of the default circle-on-line.
  - **Why:** all three curves and their legend icons looked alike, and measured and model often track within 1–2 °C.
  - **Rejected:** separating them by status hues (ISA-101: no green, amber or red on trends).
  - **Note:** `#0284C7` is a blue, like `--action` `#2563EB`, but it is used only on a canvas trend line, never on a control.
- (§9.2, §9.5, HMI Pass 3)

## 29 Nov 2026: Hot-spot live window edge fix (user decision, before the demo recording)

A **user decision**. Frontend only (`apps/web/src/chartWindow.ts`, `HotSpotChart.tsx`); no server, SSE or domain change.

- **Leading anchor (revises 28 Nov P6 "Live chart window").** In the live view the 1 h / 24 h series is the points in `(now − R, now]` **plus the latest point with `t ≤ now − R`**. The x axis stays clamped to `[now − R, now]` and the line series are clipped, so the curve enters from the left edge.
  - **Why:** with 1 SSE tick per wall-second, ×600 is 10 sim-min per tick. Dropping the point before the window left a 10-min gap at the left edge. At ×3600 a 1 h window held 0–1 points, so it drew no line at all.
  - **Rejected:** interpolating a synthetic point at `now − R` (it would show a value that was never measured).
- **1 h tab at ×3600.** While live, running and at speed ≥ 3600, the 1 h tab is disabled (50 % opacity, `not-allowed`, title "1 h spans 1 tick at ×3600 — pause or lower speed to inspect"), and an active 1 h range switches to 24 h. Pausing or lowering the speed re-enables it, and selecting it refetches the hour from `/telemetry`. Playback is unaffected.
- Tests: `apps/web/test/logic.test.ts` (`sliceWithAnchor`, `chartSeries` with `anchor`, `rangeDisabled`).
