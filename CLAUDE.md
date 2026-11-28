# CLAUDE.md: TX-01 Transformer Digital Twin

Rugged Monitoring GBPUAT take-home, Software track (brief: `docs/brief.md`).
This is a digital shadow of one 132/33 kV, 60/100 MVA ONAN/ONAF transformer, with model-based inference and a simulated return path.

## Sources of truth (read before any phase)

1. `docs/architecture.md`: every formula, number, contract, schema and UI spec. **It is authoritative.**
2. `docs/implementation_plan.md`: the phases (P0–P9), their checklists and their verification criteria.
3. This file: how to work.

If code, a test or this file disagrees with `architecture.md`, **stop and tell me**. Don't silently pick one.
If the architecture is ambiguous or seems wrong, say so and propose a fix. Don't improvise.

## Stack (fixed, so don't add or swap libraries without asking)

TypeScript strict everywhere · Node 22 · Express 5 · better-sqlite3 · zod · React 18 + Vite · ECharts · Zustand · Vitest + fast-check · supertest · pino.

## Layout

```
packages/domain   @twin/domain: pure TS (thermal, ageing, forecast, dga, duval, pd, quality, alarms, hi, codes, types, config)
apps/server       express, sim/, ingest, db, seed, api, sse
apps/web          react + vite dashboard
config/tx-01.json all parameters, each {"value": x, "src": "verified"|"check"|"design"}
docs/             architecture.md, implementation_plan.md, DECISIONS.md, brief.md
```

## Commands

`npm test` · `npm run typecheck` · `npm run lint` · `npm run dev` (from P5) · `npm run build`

## Working rules

- **One phase at a time.** Do only the phase I name. At its checkpoint, run the tests, report the results and **stop**.
- **The tests are the spec.** Expected values come from the architecture tables marked [✓ calc]. **Never change an expected value or widen a tolerance to make a test pass.** If the implementation can't hit a value, stop and show me the numbers.
- When I ask for tests first, write **only** the tests, list each expected value with its architecture § reference, and wait for my approval before you implement.
- **No magic numbers.** Every physical or tuning constant lives in `config/tx-01.json` with its src tag. Math constants (√3, ln 2) are fine inline.
- **`packages/domain` is pure.** It has no I/O, no `fs`, no network, no `Date.now()` and no `Math.random()`. It is deterministic and fully unit-testable.
- **All time is sim time** (epoch ms) from `SimClock`. Never use `Date.now()` / `new Date()` in the domain, ingest or alarm code. Wall time is only for the tick loop, the reorder-buffer timeout and `ingested_wall`.
- **Units.** τ in config is in minutes. Step functions take `dtSec`. Convert in exactly one place and name variables with units (`dtMin`, `tauOMin`, `simTsMs`).
- **Faults change physics or the sensor layer, never displayed outputs** (architecture §5, "golden rule").
- **The twin core never reads plant state or plant params.** It only sees frames that came through `IngestAdapter`.
- Seeded PRNG (mulberry32) with a separate stream per subsystem. Same seed gives a byte-identical run.
- If you deviate from the architecture for a good reason, add a dated entry to `docs/DECISIONS.md` (chosen / rejected / why) and tell me.
- At the end of each phase, give me a short list for `AI_NOTE.md`: what you generated, and which tests verify it. I write the log myself.
- Commit only when everything is green, with the message `P<n>: <summary>`.

## Known traps (check your own output for these)

| Area | Trap |
|---|---|
| Thermal Euler | Using `dt` in seconds against τ in minutes. Initialising θo at ambient instead of steady state |
| Two-stage cooling | Oil eqn uses the active stage (S_stage, τo). Winding gradient always uses K = S/100 MVA. Switching stage must not reset state |
| Duval | `<` vs `≤` on boundaries. Swapped x/y projection. Running Duval on healthy gas (must be gated) |
| DGA rates | Slope = 24 h OLS (≥ 12 samples), not consecutive difference |
| Alarms | On/off delays in **sim** time. Deadband on clear. Escalation re-arms UNACK. Late frames never raise alarms |
| better-sqlite3 | It is **synchronous**, so there is no `await db.run()`. Use `info.changes` after `ON CONFLICT DO NOTHING` |
| Express 5 | Async errors propagate natively, so don't add `express-async-errors` |
| SSE | No compression on the route. `res.flushHeaders()`. Clean up on `req.on('close')`. 15 s heartbeat |
| React | StrictMode double-mounts the EventSource, so close it in the effect cleanup. One ECharts instance + `setOption` + `dispose()` |
| UI colour | ISA-101 colour by exception. Status colours only for abnormal states. Status *text* uses the `-fg` on `-bg` pairs (§9.2) |
