# Day-ahead electricity demand: real EIA data

Data: one year of hourly demand (EIA API, Dec 2025 to Dec 2026) for five U.S. regions, with hourly
temperature from Open-Meteo weighted over each region's large cities. Every forecast starts at the
last observed hour and covers the next 24 hours; the model is refitted for each day.

Settings were chosen on days 42 to 15 before the end of the data (`scripts/eia-eval.js ... val`).
The table is the last 14 days, which were not used for any choice (`... test`). Error is MAPE over
all 14 × 24 forecast hours.

| Region | Yesterday, same hour | History-only models (v0.2) | Weather model v1 | **Weather model v2** |
|---|---|---|---|---|
| Lower 48 states | 2.56% | 3.75% | 2.72% | **1.47%** |
| California | 3.74% | 2.72% | 6.84% | **2.66%** |
| Texas | 4.26% | 6.67% | 5.01% | **2.24%** |
| New York | 3.55% | 3.96% | 4.24% | **2.45%** |
| Florida | 7.21% | 10.81% | 6.86% | **5.65%** |
| Mean | 4.26% | 5.58% | 5.13% | **2.89%** |

v2 = hour-of-week profile + heating/cooling degrees + holidays (ridge least squares on a year of
data), anchored to the same hour one day earlier: yesterday's actual plus the change the model
expects. v1 was the same model without the anchor.

Tried on the validation days and dropped: weighting recent weeks more (worse at 30 and 60 day
half-lives), solar radiation (worse), temperature response by hour of day (no change), stronger or
weaker ridge penalty (worse or no change).

**Caveat.** These checks use observed temperatures, i.e. a perfect weather forecast. The daily live
run uses real temperature forecasts and scores every forecast once the actuals arrive, next to EIA's
own day-ahead forecast; that is the number to quote.
