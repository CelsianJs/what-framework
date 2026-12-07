# Supplemental DX benchmarks

These cases measure post-mount raw HTML replacements and repeated reads of a populated form's error snapshot. The form setup and write cases provide separate diagnostic measurements.

| Case | Timed work |
| --- | --- |
| `innerHTML`, `dangerouslySetInnerHTML` | One signal write and synchronous flush on an already mounted node. Alternate two different pieces of markup. Check the element identity, new content and child replacement immediately after each timed update. |
| `form-read` | Repeated `formState.errors` reads across four prebuilt checkout forms with registered fields and varying error snapshots. Consume values on every read and verify the batch checksum. |
| `form-setup` | Construct a controller with checkout default values and register its fields. Verify representative controllers after the batch. |
| `form-write` | Set alternating email errors on the four prebuilt forms. Verify the resulting snapshots after the batch. |

## Qualification method

Use the same worker file and fixture parameters for each input. Time the public `what-core` and `what-core/form` entry points in two lanes. The source lane uses development exports from a Git archive. The shipped lane builds each archived revision with its own build script, packs `what-core`, and resolves its minified exports from an isolated consumer. Both lanes share the worktree's JSDOM and esbuild installations. The shipped lane uses Node and JSDOM for DOM work.

Run each case in a fresh process for each revision in each round. Use ten rounds with a balanced five-way order and its reversals so every label occupies each position twice. Compare the historical reference, the accepted keyed head and its immediate parent. Independent archives of the reference and keyed head provide two A/A checks per case per lane. Hold the shared benchmark lock during measurement, pin to one CPU, and use normal GC. Warm-ups and fixture checks precede the timed samples. Retain all measured samples.

Summarize each process by its median sample time in ns/op. A sample is one HTML update or one batch of form operations divided by the batch size. Form batch medians describe amortized cost per operation. Record the process range and the median and range of ten within-round elapsed-time ratios. Ratios above 1 take more time. The second through ninth ordered paired ratios give a nominal 97.9% sign interval for the median under independent rounds. Treat this per-comparison interval as descriptive on a shared machine.

For each case and lane, both A/A medians must be within a factor of 1.05 of parity, and both sign intervals must be within a factor of 1.10. Otherwise mark the timing comparison noisy. On calibrated cases, label a comparison within 5% only when its entire interval falls in the reciprocal 5% band. An interval entirely beyond either edge indicates a difference in that direction. Intervals spanning a band edge are inconclusive. The 5% band is a resolution target for this study. It has no release-gate effect.

A valid workload must also reject an HTML implementation that only mounts initial markup and a form getter that returns empty or frozen initial errors. Exercise those negative controls in disposable source copies outside the timed run. The runner records results and leaves gate policy to the release owner.

## Reproduce

From a repository checkout with npm dependencies installed, choose a new evidence directory. Preparation needs the three commits, Git, tar, npm and the checkout's installed esbuild and JSDOM. It works from archives and never builds in the checkout. Override the three revision arguments to qualify another set of inputs.

```bash
program="$HOME/.cache/whatstack-improve/program"
evidence=$(mktemp -d "$program/what/dx-supplemental.XXXXXXXX")
runner=benchmark/dx-supplemental/qualify.mjs

node "$runner" prepare "$PWD" "$evidence/run" 76b23d3c 'e2ae32e7^' e2ae32e7
node "$runner" check "$evidence/run"
flock -w 300 "$program/bench.lock" taskset -c 14 env -u NODE_OPTIONS \
  node "$runner" measure "$evidence/run"
```

Use the shared lock and an available dedicated CPU when replaying on another machine. Allow a few minutes for 500 processes. `provenance.json` records the refs, tarball hashes, toolchain and worker hash. `checks.jsonl` records 50 correctness probes. `samples.jsonl` records the raw samples in execution order and `summary.json` records the ten process medians per label, spreads, paired intervals and verdicts.
