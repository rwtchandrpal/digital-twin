# Research Note: TX-01 Transformer Digital Twin

This note covers what I studied, why I chose this design, and my sources. Confidence tags:

- **[V]** read in a cited source
- **[C]** widely reproduced from a paywalled standard, not checked against the original
- **[D]** my design choice

## 1. Problem and scope

Utilities run thousands of electrical assets, and the software that tracks their health is still young (the brief). Monitoring has to turn raw readings into an answer: is this unit healthy, and if not, why and how urgently? I built that for one 132/33 kV, 60/100 MVA ONAN/ONAF transformer.

**In scope:** a live health view from simulated temperatures, load, dissolved gas and partial discharge; explained alarms; 30 days of history; and a return path (fans on, derate) that acts on the simulator. The claim is **a digital shadow of one transformer with model-based inference and a simulated return path**.

**Out of scope:** IEC 61850/Modbus ingestion, MQTT, authentication, multiple assets, bushings, OLTC, moisture, PD patterns and machine learning.

## 2. What I studied: core concepts

- **Twin vs shadow**
  - The Digital Twin Consortium ties a twin to a real entity "at a specified frequency and fidelity". A _shadow_ has automatic data flow from the asset to the model only.
  - With no real asset, I claim the shadow level, state the fidelity (physics step ≤ 60 s) and label the return path as simulated.
- **IEC 60076-7 thermal model and ageing**
  - The hot spot can be computed from load and ambient. Paper ageing doubles every 6 K above 98 °C, which is 12.7× at 120 °C (not the "≈ 10×" I first wrote down).
  - So the hot spot is a virtual sensor, checked against a simulated fibre-optic probe, and loss of life is the integral of the ageing rate.
- **DGA: detection before diagnosis**
  - IEEE C57.104-2019 drives status by gas levels _and rates_. The Duval triangle classifies a fault but has no normal zone, and IEC 60599 interprets ratios only for abnormal DGA.
  - So detection uses 24 h rate slopes, and Duval runs only after detection, on the gas increase since onset.
- **PD trend alarming**
  - Online PD can't be calibrated to absolute pC in the field, so alarms use a learned baseline.
  - So the PD factor and alarms use the ratio ρ to that baseline (warning 2×, alarm 5×). RM's "PD > 100 pC" example matches 5× a 20 pC baseline.
- **Health index (CIGRE TB 858, TB 761)**
  - An HI aggregates condition factors and is "restricted" when inputs are missing, and weighting "can hide critical failure modes".
  - So the HI is weighted, with reason codes, capped at 30 when any factor scores 0, and carries a restricted flag.
- **ISA-18.2 alarms and ISA-101 displays**
  - Alarms need a state machine with delays, deadbands and acknowledgement. Normal operation should raise about zero alarms, and normal states should be grey.
  - So the system has an ISA-18.2 alarm engine, and the UI uses colour only for abnormal states.

I also read Rugged Monitoring's RM EYE pages (thermal-model recalibration, condition codes, fibre-optic sensing) and event-time stream processing (watermarks, idempotent writes).

## 3. Why I chose this design: research → decisions

| Research finding                                                 | Design choice                                                                                                                 | Rejected alternative and why                                                                                |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Transformer condition physics is public and matches RM's sensors | An oil-immersed power transformer                                                                                             | Switchgear or a generator: less openly citable physics                                                      |
| ML trained on my own synthetic data only learns my simulator     | IEC physics + rules; ML later, as a hybrid on fleet data (CIGRE TB 995)                                                       | ML now: nothing to validate it against                                                                      |
| A virtual sensor must be able to disagree with the measurement   | Plant parameters differ from the twin's (τo +10 %), so the residual is a real signal; cooling faults act on the oil side only | Identical parameters (residual always 0); also scaling the winding gradient (an unphysical +24 K in 15 min) |
| Healthy gas (CH₄ 20, C₂H₄ 10, C₂H₂ 0.3 ppm) reads as Duval T2    | Duval gated by detection, run on the increase since onset                                                                     | Always-on cumulative Duval: false diagnosis, and the background masks an early T1                           |
| C57.104-2019 centres on rates; analysers are noisy               | 24 h least-squares slopes (≥ 12 samples); 1,000-seed sweep: no false rate alarms                                              | Consecutive differences: noise trips them                                                                   |
| Weighting hides critical failure modes                           | HI separate from alarms, capped at 30, with a `restricted` flag                                                               | HI-driven alarms; a plain average                                                                           |
| Chatter destroys operator trust                                  | Delays, deadbands, dedup, ack; tested: a ±1 K oscillation for 2 h gives 1 alarm                                               | Simple threshold flags                                                                                      |
| DGA faults take days                                             | Accelerated clock (up to ×3600); stale thresholds scale with speed                                                            | Real time only: no gas fault in a demo                                                                      |
| Field data arrives late and duplicated                           | Per-device sequence numbers, idempotent writes, a reorder buffer, late frames to history only                                 | Rewinding the model: complex, and alarms flap                                                               |

## 4. Assumptions, unverified gaps and production delta

**Assumptions [D]:**

- Free-breathing conservator, non-upgraded Kraft paper.
- Load in pu of the 100 MVA rating; voltage not simulated.
- Ambient 17 ± 7 °C (low confidence).
- 28 % of a 180,000 h life consumed at boot.
- Hourly DGA; one operator.
- HI weights (DGA 10, thermal 8, PD 8, life 6, load 4) are illustrative.

**Unverified gaps.** Every value is tagged in `config/tx-01.json`. [C] values carry a `Check` tag where the UI shows them.

- **IEEE C57.104-2019 tables** are paywalled. The level bands are proxies from arXiv 2504.15310 [V]; the rate limits are mine [D].
- **IEC 60076-7 Ed. 2:** I couldn't read it, so these are [C]: the hot-spot equations, the ONAF parameters, the 98 / 120 / 140 °C limits and the 180,000 h life.
- **IEC 60599 typical values** are paywalled. The Duval boundaries are [C]; its geometry is [V].
- **HI bands** are [C], low confidence.
- **The tutorial video** _Digital Twins for Substation Transformers_ (YouTube ID d4Q43FfekRA) couldn't be fetched. I used my own summary of its concepts, such as the DP 1000 → 200 framing.

**What production would change:**

- Real IEDs via an IEC 61850/Modbus → MQTT gateway, with edge buffering and TLS.
- TimescaleDB with retention tiers and late-tolerant continuous aggregates.
- Thermal model calibrated from heat-run tests and fibre-optic history; online residual bias correction.
- The real IEEE and IEC tables and a utility-calibrated HI.

## 5. Sources

**Rugged Monitoring**

- [RM EYE overview](https://www.ruggedmonitoring.com)
- [RM EYE Digital Twin](https://www.ruggedmonitoring.com/rm-eye-digital-twin/)
- [Asset Health Index & Condition Codes](https://www.ruggedmonitoring.com/rm-eye-electrical-asset-health-index-condition-codes/)
- [Transformer Monitoring System](https://www.ruggedmonitoring.com/asset-monitoring/transformer-monitoring-system/)

**Thermal model and ageing (IEC 60076-7)**

- [Top-oil equation, as restated in arXiv 2501.16831](https://arxiv.org/pdf/2501.16831)
- [Ageing equation, as restated in arXiv 2509.15933](https://arxiv.org/pdf/2509.15933) (a prognostics paper; used only for the IEC formula)
- [SP Energy Networks: calibration of the IEC 60076-7 model (ONAN parameters)](https://www.spenergynetworks.co.uk/userfiles/file/TechnicalNoteOnCalibrationOfIEC60076_7Model30.pdf)

**DGA and health index**

- [arXiv 2504.15310: gas level bands and HI methods](https://arxiv.org/pdf/2504.15310)
- [Transformer Technology: the IEEE C57.104-2019 structure](https://transformer-technology.com/article-hub/the-data-behind-the-numbers-ieee-c57-104tm-2019-dga-interpretation-guide/)
- [Reinhausen: the Duval triangle in 3 minutes](https://shop.reinhausen.com/Resources/The-Duval-triangle-explained-in-3-minutes/)
- [Reinhausen: DGA interpretation guide](https://shop.reinhausen.com/Resources/The-ultimate-guide-to-DGA-Interpretation/)
- [CIGRE TB 858 (Electra summary)](https://electra.cigre.org/320-february-2022/technical-brochures/asset-health-indices-for-equipment-in-existing-substations)
- [CIGRE TB 761, via Doble's Health Score eBook](https://www.doble.com/wp-content/uploads/Doble-Health-Score-eBook.pdf)
- [CIGRE TB 995: digital twins for power transformers](https://www.e-cigre.org/publications/detail/995-digital-twins-for-power-transformers-concept-and-future-perspectives.html)

**Alarm management and HMI**

- [ISA InTech: "Applying alarm management" (ISA-18.2)](https://www.isa.org/intech/20190205/)
- Emerson alarm-management benchmarks [ADD_SOURCE_LINK] (the original PDF link now redirects to a site search)
- [Hollifield: the high-performance HMI (ISA-101)](https://www.automation.com/article/the-high-performance-hmi)
- [Control.com: "Going Gray"](https://control.com/technical-articles/going-gray/)
- [Automation World: is going gray good for HMIs?](https://www.automationworld.com/article/technologies/hmi-software/great-graphics-debate-going-gray-good-hmis)

**Digital twin definitions**

- [Digital Twin Consortium: definition of a digital twin](https://www.digitaltwinconsortium.org/initiatives/the-definition-of-a-digital-twin/)
- [Digital twin integration levels](https://en.wikipedia.org/wiki/Digital_twin_integration_level)

**Late and out-of-order data**

- [Aion: event-time streams (arXiv 2003.03604)](https://arxiv.org/pdf/2003.03604)
- [Real-time event joining with Kafka and Flink (arXiv 2410.15533)](https://arxiv.org/pdf/2410.15533)

**Hosting**

- [Render free tier](https://render.com/docs/free)
- [Render: free services stay active while receiving WebSocket messages](https://render.com/changelog/free-web-services-now-remain-active-while-receiving-websocket-messages)
