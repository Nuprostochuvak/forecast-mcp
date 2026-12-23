# Numenta Anomaly Benchmark (NAB)

[NAB](https://github.com/numenta/NAB) is a public benchmark of 58 labelled time series, most of
them real: AWS CloudWatch metrics, Twitter mention volume, ad-exchange prices, traffic sensors,
NYC taxi demand, machine temperature, 365,558 points in total. Detectors must work in real time:
each score may use only earlier data. Scores are normalised so that "detect nothing" = 0 and a
perfect detector = 100.

## Result

`forecast-mcp` streaming detector (`src/stream.js`), scored with NAB's own scorer:

| Detector | Standard | Reward low FP | Reward low FN |
|---|---|---|---|
| ARTime | 74.9 | 65.1 | 80.4 |
| Numenta HTM | 70.5 | 62.6 | 75.2 |
| CAD OSE | 69.9 | 67.0 | 73.2 |
| earthgecko Skyline | 58.2 | 46.2 | 63.9 |
| KNN CAD | 58.0 | 43.4 | 64.8 |
| **forecast-mcp (stream) v0.2** | **57.0** | **40.3** | **65.8** |
| Relative Entropy | 54.6 | 47.6 | 58.8 |
| Random Cut Forest | 51.7 | 38.4 | 59.7 |
| Twitter ADVec | 47.1 | 33.6 | 53.5 |
| forecast-mcp (stream) v0.1 | 46.8 | 25.2 | 56.8 |
| Windowed Gaussian | 39.6 | 20.9 | 47.4 |
| Etsy Skyline | 35.7 | 27.1 | 44.5 |
| Bayesian Changepoint | 17.7 | 3.2 | 32.2 |
| Random | 11.0 | 1.2 | 19.5 |

Other rows are from the NAB scoreboard. As a check of the scoring setup, rescoring the published
Windowed Gaussian results here gives exactly its published 39.65 / 20.87 / 47.41.

Reading it plainly: a simple, explainable detector (seasonal median baseline, robust noise scale,
no learning) in the upper middle of the table: above Random Cut Forest and Twitter ADVec, just
below earthgecko Skyline, and clearly behind the learning-based leaders (ARTime, HTM, CAD OSE).

## How the run is fair, and what was tuned

- Causal: every score uses only past values (there is a test that changing the future leaves past
  scores unchanged). Warm-up = NAB's probationary period (15% of a file, at most 750 points), the
  same allowance every NAB detector gets. The cycle length is detected from data already seen.
- The detector was changed **once** after seeing a NAB score, and both runs are reported:
  1. First run: score 0.0 (the optimiser preferred no detections). Two causes: in 5-minute data a
     daily cycle needs 3 days of history, more than the warm-up, so no cycle was found; and on
     heavy-tailed metrics (tweets, CPU bursts) the MAD scale is tiny, so alarms fired constantly.
  2. Second run, 46.8: re-detect the cycle as history grows; use `max(MAD, q99 / 2.576)` as the
     noise scale so heavy tails can't shrink it; stay quiet for max(30 steps, one cycle) after an
     alarm. These are general fixes, not per-file settings, but they were made with NAB results in
     view, so the score is not a blind holdout.
  3. v0.2, 57.0: tuned **on half of the files, checked on the other half** (below).

## v0.2: tuning with a held-out half

To improve the detector without fitting the benchmark, the 58 files were split in two
(`scripts/nab-tune.js`: within each category, files sorted by name, alternating A/B, so both halves
contain every kind of data). Settings were searched on half A only. Scoring used a JavaScript port
of NAB's scorer (`scripts/nab-lib.js`), checked to reproduce the official numbers exactly
(46.80 / 25.20 / 56.77 for v0.1, 39.65 / 20.87 / 47.41 for Windowed Gaussian).

Tried on A (standard profile; v0.1 = 50.5): an HTM-style anomaly likelihood (worse, 19–35), the
likelihood combined with point scores (50.3), longer or shorter quiet periods after an alarm (47–52),
other thresholds (46–53), 3 or 8 cycles in the seasonal median (49–51), longer noise windows
(56–57), and the quantile behind the noise scale. Only the last helped clearly: estimating sigma
from the 99.9th percentile of recent absolute residuals instead of the 99th (`tailQ = 0.999`) gave
60.9, with a flat plateau from 0.999 to 0.9999 (60–61), so it is not a lucky point. That single
change was kept; small gains that flipped sign between settings were not.

Then half B, untouched during the search:

| Standard profile | Half A (tuned on) | Half B (held out) | Half B, threshold from A | Full corpus |
|---|---|---|---|---|
| v0.1 | 50.5 | 43.8 | 42.7 | 46.8 |
| v0.2 | 60.9 | **55.3** | **52.6** | **57.0** |

The gain carries over to the unseen half (+11.5, or +9.9 when B must use A's threshold). Why it
works: a noise scale taken from the far tail tracks how wild a metric normally gets, so routine
bursts in heavy-tailed series (tweets, CPU) stop raising alarms, which is exactly what NAB's
false-positive cost punishes.


## Reproduce

```bash
git clone https://github.com/numenta/NAB
node scripts/nab.js NAB                       # writes NAB/results/forecastMcp/...
node scripts/nab-tune.js NAB '{"tailQ":0.999}' # halves A/B and full corpus, JS scorer
cd NAB && python run.py -d forecastMcp --optimize --score --normalize
```

NAB's scorer was written for pandas 0.23. With pandas 2–3, change one line in
`nab/labeler.py` (`labels["label"].values[indices.values] = 1` →
`labels.loc[indices, "label"] = 1`) and provide `simplejson` (or a shim that re-exports `json`).
