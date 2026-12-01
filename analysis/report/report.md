# Compose Trace analysis

Source: `analysis/sample_events.jsonl` · 12,170 events · 300 participants · 2,348 submitted posts

> Simulated data from analysis/simulate.py. The effect sizes are invented to exercise the analysis and say nothing about real behavior.

## Data quality

- Arm balance: control 96, autocomplete 101, perspective 103 (chi-square 0.26 on 2 df; above 5.99 would suggest broken randomization)
- Writing sessions with missing events: 0 of 2348
- Submits without a compose_start: 0
- Suggestions logged in the control arm (should be 0): 0
- Participants who withdrew (excluded): 0

## Outcomes by arm

Means across participants with 95% bootstrap intervals.

| Arm | Participants | Posts per participant | Posted at least once | Post length (chars) | Suggestions per post | Acceptance rate | Posts with an accepted suggestion | Kept editing after accepting |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| control | 96 | 6.59 [5.23, 8.09] | 89% [82%, 95%] | 58 [56, 60] | none | n/a | n/a | n/a |
| autocomplete | 101 | 7.74 [6.22, 9.39] | 89% [83%, 95%] | 90 [85, 95] | 1.40 [1.28, 1.52] | 37% [33%, 42%] | 41% [36%, 46%] | 64% [56%, 71%] |
| perspective | 103 | 9.06 [7.32, 11.07] | 88% [82%, 94%] | 83 [77, 89] | 1.42 [1.29, 1.56] | 22% [18%, 27%] | 26% [21%, 31%] | 67% [59%, 74%] |

## Effects compared with control

| Arm | Extra posts per participant | Change in post length (chars) |
| --- | ---: | ---: |
| autocomplete | 1.15 [-0.95, 3.33] | 32.0 [26.6, 37.3] |
| perspective | 2.46 [0.17, 4.83] | 25.1 [19.4, 31.6] |

## Does assistance help quieter users more?

Quieter users are the bottom third by baseline posting rate (at or below 0.16 posts a day before the study).

| Arm | Extra posts, quieter users | Extra posts, everyone else |
| --- | ---: | ---: |
| autocomplete | 0.51 [-0.26, 1.25] | 1.12 [-1.48, 3.87] |
| perspective | 0.25 [-0.37, 0.88] | 3.56 [0.59, 6.31] |

## How varied are the posts?

Mean pairwise cosine distance between posts within each arm, on TF-IDF vectors (higher is more varied). Sentence embeddings would replace TF-IDF for the paper.

| Arm | Diversity |
| --- | ---: |
| control | 0.916 |
| autocomplete | 0.914 |
| perspective | 0.921 |

![Posts per participant and acceptance rate by arm](arms.png)
