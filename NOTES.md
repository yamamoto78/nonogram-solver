# Nonogram solver — notes

## Design

`main.ts` (single file, Node built-ins only): exact forward/backward-DP line
solver (`solveLine`), dirty-line propagation to a fixed point (`propagate`,
incremental inside the search: a child only re-solves the lines its branch
touched), probing at every search node (`probe`: each unknown cell tried both
ways, contradictions ruled out, agreements kept), and DFS branching on whole
lines by fewest consistent placements (`countPlacements` capped DP for
ranking, `enumPlacements` only for the winning line; single-cell fallback
when every candidate line has too many placements). Budgets are deterministic
work counts: per-puzzle line-solve budget (80k small / 200k medium / 180k
big), a global 1.44M cap shared fairly, 400k nodes, probe trial caps
9000/4000/1500 by depth, 120 line solves per trial.

## Bugs found and fixed (all caught by tests, not by luck)

- **Stale DP scratch (critical).** `solveLine` reused `fwd`/`bwd` arrays but
  never wrote `fwd[j][0]` (j>=1) or `bwd[j][L]` (j<k); they kept values from
  the previous call, so the DP over-accepted and the solver under-forced
  (i003 line solving left 690 unknowns vs the kit's 4). Fix: explicitly set
  those cells (0) each pass. Caught by comparing against the kit's
  `lineSolve` per line; the brute-force test only caught it once it reused
  one `Solver` across trials.
- **`enumPlacements` leaf out-of-bounds.** When the last block ends exactly
  at the line's end, `pos = L+1` and `fb[pos]` is undefined, so the placement
  was dropped. Fix: `pos > L` counts as valid.
- **`enumPlacements` missing separator check.** The cell right after a placed
  block was never checked for FILLED, so placements that merge two blocks
  were accepted (over-count). Fix: skip a start whose trailing cell is FILLED.
- **Incremental-propagation seeding.** The first version seeded only the
  branched line in child nodes, but a line placement changes all the lines
  crossing it, so propagation stalled and the search branched blindly
  (400k nodes, ~0 line solves each). Fix: seed exactly the perpendicular
  lines through changed cells (`applyPlacement` returns them).

## What was tried

- Plain line-branching DFS (no probing): 300k, 50 s; i003 failed.
- Probing only at depth <= 1: 300k. Probing at **every** node: 600k
  (i005 solved in 12 nodes, 95k work). Probing is the difference.
- Probe restructured to apply deductions as found and continue the scan
  instead of restarting the pass after each deduction: much cheaper per node.
- **Probe-guided branching** (branch on the cell whose either value settles
  the most, measured from the probe trials): no help on big puzzles
  (i009: 37 nodes vs 36), reverted.
- **canEmpty in O(L+k)** via max/min block-count walks: WRONG. The feasible
  block count is not monotone in the split position (a FILLED cell entering
  the prefix can destroy feasibility), so the walk over-accepts and
  under-forces. Caught by the brute-force line test (118/5000 mismatches).
  Reverted to the exact O(L*k) loop.
- **Bigger budgets for big puzzles**: i007 with a 3,000,000 line-solve budget
  (6x) still unsolved (3,377 nodes, 74 s). Set2-i006 (medium, 50x41) unsolved
  even at 1,000,000. More budget does not crack them; the big-puzzle budget
  is therefore capped at 180k so the set stays well inside the 60 s wall.

## Results

- Practice set: 600,000 (i001–i006 solved; i007–i010 budget). ~19 s.
- Extra set 1 (fresh generator seed): 600,000, ~18 s.
- Extra set 2 (fresh generator seed): 500,000 (i006 medium draw failed),
  ~21 s.
- Determinism: two practice runs byte-identical (outputs and stderr logs).
- Line primitives (`solveLine`, `enumPlacements`, `countPlacements`)
  verified against brute-force enumeration on 5,000 random small lines with
  one shared solver, and against the kit's `solveLine` on every practice line.

## Open diagnosis

The four 60–70 puzzles (and occasional hard medium draws) are pure search:
line solving and probing set almost nothing at the root (e.g. i007: 4,024 of
4,026 cells unknown after both), every line has 1,000–100,000+ placements,
and single-cell/line branching with probing does not find a solution within
any affordable budget. Cracking them likely needs marginal-guided placement
ordering (exact per-cell fill probabilities from the count DP, used to order
a line's placements) or a much faster line solver (bitset DP) — both
untried for lack of time, not for lack of promise.
