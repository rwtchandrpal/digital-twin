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
