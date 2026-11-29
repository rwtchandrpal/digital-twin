# TX-01 Transformer Digital Twin

[![CI](https://github.com/rwtchandrpal/digital-twin/actions/workflows/ci.yml/badge.svg)](https://github.com/rwtchandrpal/digital-twin/actions/workflows/ci.yml)

A digital shadow of a 132/33 kV, 60/100 MVA ONAN/ONAF oil-immersed power transformer with physics-based inference (IEC 60076-7 thermal model, gated Duval DGA, trend PD, CIGRE-style Health Index, ISA-18.2 alarms) and a simulated return path.

- **Live app:** <https://tx-01-twin.onrender.com/> (Render free tier: about 45 s cold start while it boots and deterministically seeds 30 days of telemetry; the disk is ephemeral, so acks and scenarios reset on restart)
- **Research note:** [RESEARCH_NOTE.md](RESEARCH_NOTE.md) (PDF: [https://drive.google.com/file/d/1H9_3zn6YQcVEgW6V1zQK344b2gP78uR5/view])
- **AI usage note:** [docs/AI_NOTE.md](docs/AI_NOTE.md)
- **Deep dive:** [docs/architecture.md](docs/architecture.md) · [docs/implementation_plan.md](docs/implementation_plan.md)

## Capabilities and maturity

| Maturity level           | Status    | Implemented capability                                                                       |
| ------------------------ | --------- | -------------------------------------------------------------------------------------------- |
| Descriptive              | Yes       | Live values at 1 Hz, trends, 30-day history with playback                                    |
| Diagnostic               | Yes       | Virtual hot spot, paper ageing, gated Duval class, health index with reason codes            |
| Predictive               | Partly    | Time-to-limit forecast at current load, remaining-life estimate                              |
| Prescriptive [Simulated] | Simulated | Derate recommendation; fans-on and derate actions applied to the simulator, not a real asset |

Fidelity: physics step ≤ 60 s of simulated time. Stack: TypeScript end to end on Node 22, Express 5, SQLite (WAL), React 18, Vite, ECharts, Zustand and Vitest.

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

- **Key boundary:** the twin core sees only frames that pass through `IngestAdapter`; it never reads plant state. The plant's thermal parameters differ from the twin's (τo +10 %, Δθ +1 K), so the measured-vs-model residual is a real signal, not zero by construction. Faults change physics or sensors, never a displayed value.
- **Deterministic tiered seed:** 30 sim-days of history are generated at boot in about 1–1.5 s locally (15-min rollups, 1-min for the last 24 h, 1-s for the last hour). The same `SEED` and start time give a byte-identical run.
- **Streaming:** a 1 Hz SSE stream with a 600-event replay ring and `Last-Event-ID` resume; REST carries commands and history. Sim speed runs from ×1 to ×3600, so a multi-day gas fault plays out in minutes.
- **HMI:** ISA-101 colour by exception. The screen is grey when normal; colour marks only abnormal states.

## Late, duplicate and out-of-order telemetry

- **Ordering:** each frame carries `(device_id, seq, eventTs)`. Frames are ordered by per-device `seq` and placed by event time, never by arrival time.
- **Idempotency:** SQLite `UNIQUE (device_id, seq)` with `INSERT … ON CONFLICT DO NOTHING`, plus a seed watermark. Rollups merge only when a row was actually inserted, so a replay never double-counts.
- **Reordering:** a per-device buffer releases frames contiguously as gaps fill. In-order frames apply with zero added latency; after 2 s of wall time an unfilled gap is declared lost.
- **Late and buffered frames:** late frames go to history only (`arrival = 'late'`, quality `UNSCORED`). They never rewind the live model or flap alarms. Frames flushed after an uplink outage are marked `buffered`, and any alarms they raise are `retrospective`.

Details and the at-scale design (MQTT/Kafka, TimescaleDB): [architecture §7](docs/architecture.md#7-ingestion-correctness-late-duplicate-out-of-order).

## Quick start

Requires Node 22 and npm, or Docker with Compose v2.

```bash
npm install
npm run dev        # API on http://localhost:3000/api/v1
npm run dev:web    # second terminal: dashboard on http://localhost:5173
```

To serve the built UI from the API instead, run `npm run build`, restart `npm run dev` and open `http://localhost:3000`.

```bash
docker compose up --build    # UI, REST and SSE on http://localhost:3000
```

| Variable        | Default        | Meaning                                             |
| --------------- | -------------- | --------------------------------------------------- |
| `PORT`          | 3000           | HTTP port                                           |
| `DB_PATH`       | `data/twin.db` | SQLite file, deleted and rebuilt at every boot      |
| `SEED`          | 42             | Master PRNG seed; same seed + start time → same run |
| `DEFAULT_SPEED` | 60             | Start speed: 1, 60, 600 or 3600                     |

## Verification and testing

```bash
npm test                         # 680 tests: domain 360, server 196, web 124
npm run typecheck
npm run lint
python3 tools/verify_thermal.py  # independent stdlib-Python cross-check of the thermal tables
```

Expected values come from the architecture's tables, written before the code. CI runs lint, typecheck, tests, build, and a Docker boot and smoke test.

- **Thermal (IEC 60076-7):** steady hot spot 88.2 / 108.0 / 142.0 °C at K = 0.8 / 1.0 / 1.3; step crossings at 5 / 12 / 22 min; 1 s and 60 s steps agree within 0.3 K.
- **Duval:** a 10k-sample fast-check property test shows the rule classifier always matches point-in-polygon membership.
- **Health index:** worsening any single input never raises the HI; any factor scoring 0 caps it at 30 (Very Poor).
- **Alarms (ISA-18.2):** ±1 K chatter around 120 °C for 2 h gives one alarm instance; a single 135 °C spike gives none.
- **Ingestion:** reorder, late, duplicate-replay, 20-min outage and 5-hour gap tests.
- **False alarms:** a 100-seed, 3-sim-day sweep with noise on raises zero warning-or-above alarms.

## Assumptions, scope and production path

| #   | Assumption                                                                                            | Tag                 |
| --- | ----------------------------------------------------------------------------------------------------- | ------------------- |
| A1  | 132/33 kV, 60 MVA ONAN / 100 MVA ONAF, YNd11, free-breathing conservator, non-upgraded Kraft paper    | [D]                 |
| A2  | pu load is referenced to 100 MVA ONAF; LV current from nominal 33 kV (1,750 A); voltage not simulated | [D]                 |
| A3  | Site: Pantnagar, late November; ambient 17 °C mean ± 7 °C, peak at 15:00                              | [D], low confidence |
| A4  | 15 years in service; 28 % of 180,000 h insulation life consumed at boot                               | [D] / [C]           |
| A5  | Online DGA sample every simulated hour; edge monitor samples every tick                               | [D]                 |
| A6  | One transformer, one operator, no authentication                                                      | [D]                 |

Tags: [V] read in a cited source; [C] widely reproduced from a paywalled standard, not checked against the original; [D] design choice. Every parameter lives, tagged, in [`config/tx-01.json`](config/tx-01.json). Out of scope by design: IEC 61850/Modbus gateway, MQTT, auth, fleet view and ML.

**What production would change:**

- Real IEDs through an IEC 61850/Modbus → MQTT gateway, with edge buffering, device auth and TLS.
- TimescaleDB hypertables with continuous aggregates whose refresh window covers the expected lateness, and a raw → 1-min → 1-h retention ladder.
- Thermal model calibration from heat-run tests and fibre-optic history, with online bias correction of the residual.
- The official IEEE C57.104 and IEC 60599 tables, a utility-calibrated HI, RBAC, alarm shelving and an audit export.