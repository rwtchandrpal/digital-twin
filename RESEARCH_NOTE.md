# Research Note: TX-01 Transformer Digital Twin

## What I studied

**Twin vs shadow.**

- The Digital Twin Consortium defines a twin as a virtual representation synchronised with a real thing "at a specified frequency and fidelity".
- The integration-level literature separates three levels:
  - a _model_: manual data in both directions
  - a _shadow_: automatic asset → model
  - a _twin_: automatic in both directions
- I have no real asset, so the honest claim is **a digital shadow of one transformer with model-based inference and a simulated return path**. The return path acts only on a simulator.
- CIGRE TB 995 (digital twins for power transformers) frames the same ladder for transformers and points to hybrid physics + data models once fleet data exist.

**Thermal model and ageing (IEC 60076-7).**

- The loading guide's differential model gives top-oil and hot-spot temperatures from load and ambient, with oil and winding time constants.
- I took:
  - the top-oil equation as restated in arXiv 2501.16831
  - the ONAN parameters from the SP Energy Networks calibration note (Annex E values)
  - the hot-spot terms and ONAF values as widely reproduced [C]
- Paper ageing for non-upgraded Kraft is V = 2^((θh − 98)/6). That is 12.7× at 120 °C, not the "≈ 10×" I first wrote down.
- Loss of life is the integral of V.

**DGA detection and Duval diagnosis.**

- IEEE C57.104-2019 changed DGA from fixed "conditions" to **status levels driven by gas levels and rates of change**.
- The Transformer Technology summary describes that structure, but the tables themselves are paywalled.
- For level bands I used the published bands in arXiv 2504.15310 [V] as proxies.
- The Reinhausen material makes the key distinction: **the Duval triangle classifies a fault; it doesn't detect one**. It has no "normal" zone.
- IEC 60599 says to interpret gas ratios only when DGA is abnormal.

**PD trend alarming.**

- Online PD sensors can't be calibrated to absolute pC in the field, so utilities alarm on a **learned baseline and its trend**, not on a fixed level.
- RM's own example ("PD > 100 pC") matches a 5× ratio on a 20 pC baseline.

**Health index (CIGRE TB 858, TB 761).**

- TB 858 defines an asset health index built from condition factors, and a "restricted" state when inputs are missing or stale.
- TB 761 (via Doble's summary) warns that weighting "can hide critical failure modes".
- The weighted-sum form follows the method reviewed in arXiv 2504.15310 (Jahromi-style).

**Alarm management (ISA-18.2) and HMI (ISA-101).**

- ISA-18.2 gives the alarm state machine (unacknowledged / acknowledged / return-to-normal), on/off delays, deadbands and rate targets. Emerson's benchmarks: about 0 alarms in normal operation.
- High-performance HMI practice (ISA-101, "going gray") keeps normal states neutral, so an abnormal state is found in seconds.

**RM EYE.**

- Rugged Monitoring's Digital Twin, Asset Health Index & Condition Codes and Transformer Monitoring pages show the product framing: a thermal model with recalibration, explained health findings with condition codes, and fibre-optic hot-spot measurement.
- I used them as inspiration, not as a template.

**Late and out-of-order data.**

- Event-time stream processing (Aion, arXiv 2003.03604) shows why lateness must be handled by event time with explicit watermarks.
- Kafka/Flink practice (arXiv 2410.15533, on real-time event joining) pairs at-least-once delivery with keyed, idempotent writes.

## Why the design follows from it

1. **Transformer, not switchgear or a generator.** Its condition physics is public and citable (IEC 60076-7, Duval, HI methods), and it matches RM's flagship sensors (fibre-optic hot spot, online DGA, PD).
2. **Physics over ML.** An ML model trained on data I generated myself would only learn my simulator. The IEC model can be checked by hand: every expected value in the tests was recomputed by an independent script. ML belongs later, as a hybrid on real fleet data (TB 995).
3. **The plant and the twin differ on purpose.**
   - The simulated plant uses slightly different thermal parameters (τo +10 %), so the measured-vs-model **residual** is a real signal. A cooling fault that no sensor reports (fans still read ON) shows up only there.
   - The fault acts on the **oil side only**. The AI's first draft also scaled the winding gradient. I re-simulated it and rejected the result: an unphysical +24 K jump in 15 min (see the AI note).
4. **Gated and incremental Duval.**
   - The healthy background gas (CH₄ 20, C₂H₄ 10, C₂H₂ 0.3 ppm) classifies as **T2**. Running Duval on healthy gas would diagnose a fault that isn't there.
   - So the triangle opens only after detection (status ≥ 2 or a rate exceedance, sum ≥ 10 ppm). It then classifies the **increase since onset**, so a 15-year background doesn't mask an early T1.
5. **Rate over level.** C57.104-2019 puts rates at the centre. Rates are 24 h least-squares slopes (≥ 12 hourly samples), not sample-to-sample differences, so 1.5 % analyser noise can't trip them. A 1,000-seed sweep at background gave no false rate alarms.
6. **HI ≠ alarms.**
   - Alarms are for "act now". The HI is for "plan".
   - They are separate engines. The HI has reason codes, a **worst-case cap at 30** when any factor scores 0 (TB 761), and a `restricted` flag when data is stale (TB 858).
   - A cooling-residual alarm changes the thermal finding's cause but not the score.
7. **ISA-18.2 and ISA-101 in the UI.**
   - On/off delays and deadbands stop a ±1 K oscillation around a limit from chattering. A test asserts exactly one instance over 2 h.
   - Normal is grey. Threshold lines are coloured only by the active alarm's severity, so a healthy screen has no red or amber.
8. **Time acceleration.**
   - DGA faults take days. A ×3600 sim clock shows them in about 100 s.
   - The cost: network tolerances scale with speed. The 2 s reorder window is 2 sim-hours at ×3600, so stale thresholds are floored by wall-clock latency × speed, and outage demos run at ×60.

## Sources

- Rugged Monitoring: [RM EYE overview](https://www.ruggedmonitoring.com) · [Digital Twin](https://www.ruggedmonitoring.com/rm-eye-digital-twin/) · [Asset Health Index & Condition Codes](https://www.ruggedmonitoring.com/rm-eye-electrical-asset-health-index-condition-codes/) · [Transformer Monitoring System](https://www.ruggedmonitoring.com/asset-monitoring/transformer-monitoring-system/)
- IEC 60076-7 top-oil equation as restated in [arXiv 2501.16831](https://arxiv.org/pdf/2501.16831). The ageing equation as restated in [arXiv 2509.15933](https://arxiv.org/pdf/2509.15933) (a Bayesian PINN prognostics paper; used only for the IEC formula)
- ONAN parameters: [SP Energy Networks, calibration of the IEC 60076-7 model](https://www.spenergynetworks.co.uk/userfiles/file/TechnicalNoteOnCalibrationOfIEC60076_7Model30.pdf)
- DGA bands and HI method: [arXiv 2504.15310](https://arxiv.org/pdf/2504.15310)
- Duval: [Reinhausen, the Duval triangle in 3 minutes](https://shop.reinhausen.com/Resources/The-Duval-triangle-explained-in-3-minutes/) · [Reinhausen, DGA interpretation guide](https://shop.reinhausen.com/Resources/The-ultimate-guide-to-DGA-Interpretation/)
- IEEE C57.104-2019 structure: [Transformer Technology](https://transformer-technology.com/article-hub/the-data-behind-the-numbers-ieee-c57-104tm-2019-dga-interpretation-guide/)
- Health index: [CIGRE TB 858 (Electra summary)](https://electra.cigre.org/320-february-2022/technical-brochures/asset-health-indices-for-equipment-in-existing-substations) · [TB 761 via Doble](https://www.doble.com/wp-content/uploads/Doble-Health-Score-eBook.pdf) · [TB 995](https://www.e-cigre.org/publications/detail/995-digital-twins-for-power-transformers-concept-and-future-perspectives.html)
- ISA-18.2: [ISA InTech, "Applying alarm management"](https://www.isa.org/intech/20190205/) · Emerson alarm-management benchmarks (the original PDF link, `emerson.com/documents/automation/alarm-management-en-57058.pdf`, now redirects to a site search; not re-verified)
- ISA-101 / high-performance HMI: [ISA, Hollifield, "the high-performance HMI"](https://www.automation.com/article/the-high-performance-hmi) (the old blog.isa.org link redirects here) · [Control.com, "Going Gray"](https://control.com/technical-articles/going-gray/) · [Automation World](https://www.automationworld.com/article/technologies/hmi-software/great-graphics-debate-going-gray-good-hmis)
- Digital twin definitions: [Digital Twin Consortium](https://www.digitaltwinconsortium.org/initiatives/the-definition-of-a-digital-twin/) · [integration levels](https://en.wikipedia.org/wiki/Digital_twin_integration_level)
- Late data: [Aion, arXiv 2003.03604](https://arxiv.org/pdf/2003.03604) · [Kafka/Flink event joining, arXiv 2410.15533](https://arxiv.org/pdf/2410.15533)
- Hosting: [Render free tier](https://render.com/docs/free) · [Render: free services stay active while receiving WebSocket messages](https://render.com/changelog/free-web-services-now-remain-active-while-receiving-websocket-messages)

## What I could not verify

- **IEEE C57.104-2019 Tables 1–4** are paywalled. The status logic (levels + rates) follows the published structure, but the thresholds are proxies: the arXiv 2504.15310 bands [V] stand in for the IEEE tables, and the rate limits are design choices [D]. Sealed vs free-breathing and O₂/N₂ variants aren't modelled.
- **IEC 60076-7 Ed. 2** isn't something I could read. These are [C], widely reproduced but not checked against the original:
  - the hot-spot equations and the ONAF parameters
  - the 98 / 120 / 140 °C limits
  - the 180,000 h normal life
  - the stability bound dt ≤ τw/2
- **IEC 60599** typical values (for the Duval gate) are paywalled. The gate uses the proxy bands. Duval zone boundaries are [C]; the percentages and plot geometry are [V].
- **Health-index weights and bands** are illustrative [D] / [C], not utility-calibrated.
- **The tutorial video** _Digital Twins for Substation Transformers_ (YouTube d4Q43FfekRA) could not be fetched during research. I used its concepts as I had summarised them, for example the DP 1000 → 200 framing behind the illustrative DP readout.
- **One source page could not be re-checked:** Control.com "Going Gray" sits behind a bot challenge. The RM pages, Digital Twin Consortium, the ISA article and the SP Energy Networks PDF were re-opened in a browser on 29 Nov.
