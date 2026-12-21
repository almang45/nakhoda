# Map A/B results: <date>, <machine>

- Repo: apache/commons-lang `rel/commons-lang-3.17.0` (`29ccc7665f3bc5d84155a3092ab2209a053324e6`)
- Nakhoda commit:
- Claude Code version:
- Model (from the usage records):
- Account (name only):
- Runs: A/B × 3, interleaved (A B A B A B); C:
- Raw files: `docs/bench/map-ab/raw/<arm>-<rep>/`
- Prompts: `scripts/bench/map-ab/prompts.txt` at the Nakhoda commit above

## Table

<!-- paste the summarize.mjs output here -->

| Arm | Runs | Prompt tokens / turn | Prompt tokens turn 1 | Cache read / turn | Cache write / turn | Output / turn | Cost / run (USD) | Tool calls to `nakhoda-map` / run |
|---|---|---|---|---|---|---|---|---|
| A brief off | | | | | | | | |
| B brief on | | | | | | | | |
| C map off | | | | | | | | |

Acceptance:

## Notes

- Model output is not deterministic: three runs give a spread, not a p-value.
- Brief on but tools never used, and tools used a lot, are different outcomes: see the map calls per run.
- Cache behaviour (#96): with the brief on, turns 2–20 should show cache reads and cache writes only for the new suffix.
