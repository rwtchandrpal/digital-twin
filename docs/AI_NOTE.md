# AI Note

An AI coding assistant (Claude, in Claude Code) worked with me throughout the build. This note covers three things: which parts it produced, how I checked them, and one place where I overruled it.

## Which parts AI produced

| Part                                                                                          | Produced by AI                                                                                         | My part                                                                                             |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Design ([architecture.md](architecture.md), [implementation_plan.md](implementation_plan.md)) | Drafts from my research and Q&A, including the parameter tables and the recomputed [✓ calc] values     | Asset choice, scope, the tiered seed, SSE over WebSocket, Express over Fastify, every spec decision |
| Domain (`packages/domain`)                                                                    | Implementation of thermal, ageing, forecast, DGA, Duval, PD, data quality, alarms and the health index | Tests reviewed or written from the architecture values before implementation; the spec gaps decided |
| Server, simulator, web                                                                        | Implementation and most tests                                                                          | Each review finding decided before code was written                                                 |
| Docs                                                                                          | Drafts of the README, the research note and this note                                                  | Review and the final wording                                                                        |

## How I checked it

- **Tests came first.** Expected values come from the architecture tables marked [✓ calc], which were recomputed by script at design time. The AI had to pass the tests, not define them. No tolerance was widened to make a test pass.
- **Independent cross-check.** I wrote [`tools/verify_thermal.py`](../tools/verify_thermal.py), a pure-stdlib Python re-implementation of the thermal model, to check the TypeScript model and the §4.1 expected values independently.
- **Mutation checks.** In each phase I changed a constant or an operator by hand and required at least one test to fail: 18 mutations in P3, 20 in P4, 4 in P6 web, 23 in P7. When a mutation survived, the test was strengthened.
- **Seed sweeps, not one lucky seed.** A 100-seed sweep caught a cold-start false `DGA.STATUS` alarm that seed 42 passed. A 6-point OLS slope caused it, and raising the minimum to 12 samples fixed it.
- **Running checks.** I scripted checks against the running server and the deployed URL: ack flow, chaos counters, a 10-minute SSE hold, cold start, and ARCING on a fresh boot. For the UI, I did some checks myself in the browser and the AI drove a real browser for others.

## Where I overruled AI: the fan-failure model

- **What the AI drafted.** The first thermal model scaled the **winding gradient** with the cooling stage as well as the oil side. A fan failure then raised the hot spot by **+24 K within 15 min**. That is unphysical: internal oil flow is "ON" in both stages, so losing the fans should not change the winding gradient.
- **How I caught it.** I re-simulated the draft at design time.
- **What I chose.** Only the oil side loses cooling. The oil equation uses the active stage (ONAN 60 MVA, τo 210 min; ONAF 100 MVA, τo 150 min). The winding gradient always uses K = S / 100 MVA (architecture §4.1).
- **Result.** The measured-minus-model residual now grows gradually: **7.1 K at 15 min, 19.7 K at 60 min, 40.6 K at 240 min** (85 MVA, 18 °C). The `COOL.RESIDUAL` alarm (> 7 K for 30 min) depends on that slow signal.
- **Evidence.** `packages/domain/test/thermal.test.ts` (fan-failure cases, ±0.3 K). In P4 a mutation that let `COOLING_DEGRADATION` change K again is killed by the tests.
