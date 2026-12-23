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
| Relative Entropy | 54.6 | 47.6 | 58.8 |
| Random Cut Forest | 51.7 | 38.4 | 59.7 |
| Twitter ADVec | 47.1 | 33.6 | 53.5 |
| **forecast-mcp (stream)** | **46.8** | **25.2** | **56.8** |
| Windowed Gaussian | 39.6 | 20.9 | 47.4 |
| Etsy Skyline | 35.7 | 27.1 | 44.5 |
| Bayesian Changepoint | 17.7 | 3.2 | 32.2 |
| Random | 11.0 | 1.2 | 19.5 |

Other rows are from the NAB scoreboard. As a check of the scoring setup, rescoring the published
Windowed Gaussian results here gives exactly its published 39.65 / 20.87 / 47.41.

Reading it plainly: a simple, explainable detector that lands mid-table, level with Twitter's
ADVec and well above windowed-Gaussian and Etsy Skyline, and clearly behind the learning-based
leaders (HTM, ARTime, CAD OSE). It is weakest on the low-false-positive profile: it raises more
alarms than the best detectors.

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

## Reproduce

```bash
git clone https://github.com/numenta/NAB
node scripts/nab.js NAB                       # writes NAB/results/forecastMcp/...
cd NAB && python run.py -d forecastMcp --optimize --score --normalize
```

NAB's scorer was written for pandas 0.23. With pandas 2–3, change one line in
`nab/labeler.py` (`labels["label"].values[indices.values] = 1` →
`labels.loc[indices, "label"] = 1`) and provide `simplejson` (or a shim that re-exports `json`).
