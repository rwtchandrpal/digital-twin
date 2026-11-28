# AI Note — TX-01 Transformer Digital Twin

## Log

| Date / phase      | What AI produced                                   | How I verified it                                                                           | Outcome                                                                         |
| ----------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 27 Nov / design   | Thermal parameter table, initial fan-failure model | Re-simulated: the first model scaled the winding gradient too → +24 K in 15 min, unphysical | **Overruled**: oil-side-only cooling loss; residual now 7 K @15 min, ~41 K @4 h |
| 27 Nov / research | "Ageing ≈ 10× at 120 °C" in notes                  | Computed 2^((120−98)/6) = 12.7                                                              | **Overruled**                                                                   |
| 27 Nov / design   | AI recommended Fastify                             | —                                                                                           | **I overruled AI**: Express, for familiarity                                    |
| 27 Nov / design   | Palette usage                                      | WCAG ratios computed (#D97706 on white = 3.19)                                              | Adjusted: tinted text pairs for status text                                     |

## The one place I overruled AI
