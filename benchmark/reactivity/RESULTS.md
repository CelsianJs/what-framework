# Signal-engine benchmark

**Full-size run.**

- 2026-12-04T21:05:44.337Z · 174.1 s wall time
- Node v24.22.3, V8 13.6.233.17-node.63
- AMD RYZEN AI MAX+ 395 w/ Radeon 8060S (32 logical CPUs, 125 GiB), linux 7.2.8-9-omarchy x64
- Upstream commit `56eb45e84b3f6fcfa867840725e66b59a9b7467a`
- Working-tree What reactive.js SHA-256 `18a1d0483ec2f1f35423c63edb9dfd712c180ebebde541215d7099d44ed4bb24`
- Solid 1.9.20, @solidjs/signals 2.0.3, Alien 3.2.1, Preact 1.14.5
- Case limit 180 s, V8 old-space limit 768 MiB per child process

## Elapsed milliseconds

Each cell is the median of raw samples. The S.js rows retain the upstream sum of fastest per-subcase samples. Failed and incomplete runs have no ranked timing.

| Workload | what | Solid 1.9 | Solid 2.0 signals | Alien | Preact |
| --- | --- | --- | --- | --- | --- |
| avoidablePropagation | 41.653 | 153.446 | 328.393 | 29.440 | 35.220 |
| broadPropagation | 79.981 | 273.116 | 484.078 | 60.921 | 82.023 |
| deepPropagation | 25.593 | 105.976 | 158.807 | 20.029 | 25.714 |
| diamond | 49.737 | 190.546 | 391.209 | 32.964 | 55.723 |
| mux | 70.496 | 155.007 | 155.339 | 65.856 | 70.838 |
| repeatedObservers | 4.921 | 28.183 | 67.519 | 4.522 | 5.080 |
| triangle | 16.440 | 57.684 | 128.719 | 12.979 | 18.852 |
| unstable | 11.015 | 38.270 | 114.503 | 11.123 | 15.103 |
| molBench | 17.399 | 21.403 | 22.736 | 17.261 | 17.368 |
| createSignals | 9.778 | 1.386 | 1.659 | 1.179 | 1.307 |
| createComputations | 51.934 | 102.934 | 154.667 | 63.771 | 68.324 |
| updateSignals | 238.779 | 610.389 | 1415.510 | 243.010 | 247.961 |
| cellx1000 | 0.543 | 1.053 | 2.225 | 0.406 | 0.505 |
| cellx2500 | 1.821 | 3.555 | 6.585 | 1.402 | 1.732 |
| 2-10x5 - lazy80% | 152.412 | 939.230 | 1029.384 | 111.313 | 191.359 |
| 6-10x10 - dyn25% - lazy80% | 96.280 | 315.492 | 428.381 | 86.028 | 120.872 |
| 4-1000x12 - dyn5% | 217.491 | 726.239 | 843.023 | 194.689 | 274.365 |
| 25-1000x5 | 303.642 | 762.743 | 1083.053 | 250.993 | 398.201 |
| 3-5x500 | 72.404 | 213.351 | 328.004 | 58.816 | 91.801 |
| 6-100x15 - dyn50% | 137.607 | 307.055 | 475.722 | 119.016 | 148.223 |
| Geometric mean vs row fastest (20/20 shared passes) | 1.31× | 3.32× | 5.43× | 1.01× | 1.31× |
| Upstream adapter checks | passed | passed | passed | passed | passed |

## Executed callbacks

Computed / effect callbacks. Kairo counts cover one warmed invocation, cellx covers graph creation plus one update, S.js totals aggregate one sample per subcase, and dynamic rows show the built-in computed count for the last timed replay. Dynamic effect counts are unavailable. The JSON includes the full-size dynamic verification counts and S.js subcases.

| Workload | what | Solid 1.9 | Solid 2.0 signals | Alien | Preact |
| --- | --- | --- | --- | --- | --- |
| avoidablePropagation | 2,002 / 0 | 2,002 / 0 | 2,002 / 0 | 2,002 / 0 | 2,002 / 0 |
| broadPropagation | 5,100 / 2,550 | 5,100 / 2,550 | 5,100 / 2,550 | 5,100 / 2,550 | 5,100 / 2,550 |
| deepPropagation | 2,550 / 51 | 2,550 / 51 | 2,550 / 51 | 2,550 / 51 | 2,550 / 51 |
| diamond | 3,006 / 501 | 3,006 / 501 | 3,006 / 501 | 3,006 / 501 | 3,006 / 501 |
| mux | 1,836 / 18 | 1,836 / 18 | 1,836 / 18 | 1,836 / 18 | 1,836 / 18 |
| repeatedObservers | 101 / 101 | 101 / 101 | 101 / 101 | 101 / 101 | 101 / 101 |
| triangle | 1,010 / 101 | 1,111 / 101 | 1,010 / 101 | 1,010 / 101 | 1,010 / 101 |
| unstable | 202 / 101 | 303 / 101 | 302 / 101 | 202 / 101 | 202 / 101 |
| molBench | 9 / 4 | 10 / 4 | 10 / 4 | 9 / 4 | 9 / 4 |
| createSignals | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| createComputations | 0 / 675,100 | 0 / 675,100 | 0 / 675,100 | 0 / 675,100 | 0 / 675,100 |
| updateSignals | 0 / 11,300,400 | 0 / 11,300,400 | 0 / 11,300,400 | 0 / 11,300,400 | 0 / 11,300,400 |
| cellx1000 | 8,000 / 8,000 | 8,000 / 8,000 | 8,000 / 8,000 | 8,000 / 8,000 | 8,000 / 8,000 |
| cellx2500 | 20,000 / 20,000 | 20,000 / 20,000 | 20,000 / 20,000 | 20,000 / 20,000 | 20,000 / 20,000 |
| 2-10x5 - lazy80% | 3,480,000 / — | 8,400,000 / — | 3,480,000 / — | 3,480,000 / — | 3,480,000 / — |
| 6-10x10 - dyn25% - lazy80% | 1,155,000 / — | 1,290,000 / — | 1,155,000 / — | 1,155,000 / — | 1,155,000 / — |
| 4-1000x12 - dyn5% | 1,463,000 / — | 1,463,000 / — | 1,463,000 / — | 1,463,000 / — | 1,463,000 / — |
| 25-1000x5 | 732,000 / — | 732,000 / — | 732,000 / — | 732,000 / — | 732,000 / — |
| 3-5x500 | 1,246,500 / — | 1,246,500 / — | 1,246,500 / — | 1,246,500 / — | 1,246,500 / — |
| 6-100x15 - dyn50% | 1,078,000 / — | 1,078,000 / — | 1,078,000 / — | 1,078,000 / — | 1,078,000 / — |

## Failed or incomplete cases

None.

See results.json for sample arrays, per-case exit status and assertion details. These synthetic graph workloads measure different work across engines when callbacks are skipped or retried. Ratios apply only to the shared passing workload set.
