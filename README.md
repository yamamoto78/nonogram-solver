# nonogram-solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/yamamoto78/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/yamamoto78/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

An exact nonogram solver in a single TypeScript file, written for make.fun's
"Build the best nonogram solver, 2 December 2026" bounty
(`nonogram-solver-01-run-20261202`). One run answers a whole set of 10 puzzles
in about 19 seconds, deterministically.

## How it solves

- **Exact line solving.** Each row and column is solved by forward/backward
  dynamic programming over its block placements: every placement consistent
  with the clue and the cells known so far is weighed, and the cells every
  placement agrees on are settled. Lines are re-solved to a fixed point, only
  the lines a change touched (dirty-line propagation), with all scratch
  buffers reused.
- **Probing at every search node.** Each unknown cell is tried filled and
  empty (with a small, fixed work cap per trial); a value that contradicts is
  ruled out, and the cells both trials agree on are kept. Probing is the
  search's main pruning tool: it collapses the tree from thousands of nodes
  to a handful on the puzzles it can crack.
- **Line branching.** When propagation and probing stall, the search branches
  on the unsolved line with the fewest consistent placements (counted by a
  capped counting DP, placements enumerated only for the winning line) and
  tries each placement in turn; if every candidate line has too many
  placements it branches on one well-chosen cell of that line instead.
- **Deterministic budgets only.** Every limit is a work count (line solves,
  search nodes, probe trials) — never the wall clock, `Date`, or
  `Math.random` — so two executions write the same bytes.

## Local grade (kit practice set)

600,000 / 1,000,000 — 6 of 10 instances solved exactly (i001–i006), in ~19 s
of the 60 s wall. Two extra sets drawn from the kit generator with fresh seeds
scored 600,000 and 500,000. Determinism verified by byte-identical repeat
runs. The four 60–70-a-side puzzles are not solved: line solving and probing
set almost nothing on them, and the search does not crack them even with six
times the budget (see NOTES.md).

## Run it

```sh
node main.ts
```

`main.ts` is the whole solver (Node 22, TypeScript with erasable syntax only,
standard library only). It reads every puzzle under `/input/<id>/puzzle.txt`
(or `$MAKEFUN_INPUT_DIR`) and writes `/output/<id>/solution.txt` (`#` filled,
`.` empty, one line per row). Progress lines go to stderr (one per puzzle:
size, solved/budget, line solves spent, search nodes); they do not affect the
output files.
