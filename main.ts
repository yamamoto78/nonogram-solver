// nonogram-solver-01 entry: "LineBranch" solver.
// Approach: exact forward/backward-DP line solving (every placement of a line's blocks
// weighed, cells forced in all of them settled), dirty-line propagation to a fixed point,
// then depth-first search that branches on whole LINES: at each node it picks the
// unsolved line with the fewest consistent placements (counted by capped enumeration),
// tries each placement in turn, and falls back to branching on a single well-chosen cell
// of that line when every candidate line has too many placements. Propagation inside
// the search is incremental: a child node only re-solves the lines its branch touched,
// because the parent was already at a fixed point. All budgets are deterministic work
// counts (line solves / search nodes) -- the program never reads the wall clock, Date,
// Math.random or the environment as a source of variation, so two executions write the
// same bytes.
// Revision (after the first working version): probing now runs at every search
// node (not just near the root) and the big-puzzle budgets are capped at
// 180k line solves so the set stays well inside the wall; the branch-candidate
// selection collects all unsolved lines and sorts once instead of re-sorting
// on every insertion.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// ---- puzzle ---------------------------------------------------------------

type Puzzle = { width: number; height: number; rows: number[][]; cols: number[][] };

function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n');
  const [width, height] = lines[0]!.trim().split(/\s+/).map(Number);
  const clue = (l: string): number[] => {
    const t = l.trim();
    return t === '0' || t === '' ? [] : t.split(/\s+/).map(Number);
  };
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]!));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]!));
  return { width, height, rows, cols };
}

// ---- solver ---------------------------------------------------------------

// One line's placement, as its blocks' start positions (length = clue length).
type Placement = Int16Array;

class Solver {
  W: number;
  H: number;
  rows: number[][];
  cols: number[][];
  work = 0; // line solves spent
  nodes = 0; // search nodes visited
  budget: number; // line-solve budget for this puzzle
  nodeBudget: number;
  aborted = false;
  solution: Int8Array | null = null;

  // Reused scratch, sized to the largest line / longest clue of this puzzle.
  fwd: Uint8Array;
  bwd: Uint8Array;
  cnt: Int32Array;
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  canEmpty: Uint8Array;
  fillMark: Int32Array;
  fillCount: Int32Array;
  rowOut: Int8Array;
  colBuf: Int8Array;
  colOut: Int8Array;
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
  img: Int8Array; // working image for placement expansion
  starts: Int16Array; // working block starts for placement enumeration
  suffixLen: Int32Array; // suffix sums of clue lengths, per enumeration

  constructor(p: Puzzle, budget: number, nodeBudget: number) {
    this.W = p.width;
    this.H = p.height;
    this.rows = p.rows;
    this.cols = p.cols;
    this.budget = budget;
    this.nodeBudget = nodeBudget;
    const maxL = Math.max(p.width, p.height);
    let maxK = 0;
    for (const c of [...p.rows, ...p.cols]) if (c.length > maxK) maxK = c.length;
    this.fwd = new Uint8Array((maxK + 1) * (maxL + 1));
    this.bwd = new Uint8Array((maxK + 1) * (maxL + 2));
    this.cnt = new Int32Array((maxK + 1) * (maxL + 1));
    this.emptyBefore = new Int32Array(maxL + 1);
    this.filledBefore = new Int32Array(maxL + 1);
    this.canEmpty = new Uint8Array(maxL);
    this.fillMark = new Int32Array(maxL + 1);
    this.fillCount = new Int32Array(maxL);
    this.rowOut = new Int8Array(p.width);
    this.colBuf = new Int8Array(p.height);
    this.colOut = new Int8Array(p.height);
    this.rowDirty = new Uint8Array(p.height);
    this.colDirty = new Uint8Array(p.width);
    this.img = new Int8Array(maxL);
    this.starts = new Int16Array(maxK);
    this.suffixLen = new Int32Array(maxK + 2);
  }

  /**
   * Solve one line exactly: `line` (UNKNOWN/FILLED/EMPTY) against `clue`.
   * Writes the cells every consistent placement agrees on into `out`
   * (UNKNOWN where placements disagree) and returns false on contradiction.
   * Forward/backward dynamic programming over block placements.
   */
  solveLine(line: Int8Array, clue: number[], out: Int8Array): boolean {
    const L = line.length;
    const k = clue.length;
    const eb = this.emptyBefore;
    const fb = this.filledBefore;
    eb[0] = 0;
    fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (line[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (line[i] === FILLED ? 1 : 0);
    }
    // fwd[j * (L+1) + i]: blocks 0..j-1 fit inside [0, i).
    const W1 = L + 1;
    const fwd = this.fwd;
    for (let i = 0; i <= L; i++) fwd[i] = fb[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1]!;
      const base = j * W1;
      const prev = (j - 1) * W1;
      fwd[base] = 0; // blocks cannot fit in the empty prefix [0, 0); the scratch is reused, so set it
      for (let i = 1; i <= L; i++) {
        let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
        if (!ok) {
          const s = i - len;
          if (s >= 0 && eb[i]! - eb[s]! === 0) {
            if (j === 1) ok = fwd[s] === 1;
            else ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
          }
        }
        fwd[base + i] = ok ? 1 : 0;
      }
    }
    if (fwd[k * W1 + L] !== 1) return false;

    // bwd[j * (L+2) + i]: blocks j..k-1 fit inside [i, L).
    const W2 = L + 2;
    const bwd = this.bwd;
    for (let i = 0; i <= L; i++) bwd[k * W2 + i] = fb[L]! - fb[i]! === 0 ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j]!;
      const base = j * W2;
      const next = (j + 1) * W2;
      bwd[base + L] = 0; // blocks cannot fit in the empty suffix [L, L); the scratch is reused, so set it
      for (let i = L - 1; i >= 0; i--) {
        let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
        if (!ok) {
          const e = i + len;
          if (e <= L && eb[e]! - eb[i]! === 0) {
            if (j === k - 1) ok = bwd[k * W2 + e] === 1;
            else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
          }
        }
        bwd[base + i] = ok ? 1 : 0;
      }
    }

    const canEmpty = this.canEmpty;
    const fillMark = this.fillMark;
    for (let c = 0; c < L; c++) {
      canEmpty[c] = 0;
      fillMark[c] = 0;
    }
    fillMark[L] = 0;
    for (let c = 0; c < L; c++) {
      if (line[c] === FILLED) continue;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
          canEmpty[c] = 1;
          break;
        }
      }
    }
    for (let j = 0; j < k; j++) {
      const len = clue[j]!;
      for (let s = 0; s + len <= L; s++) {
        if (eb[s + len]! - eb[s]! !== 0) continue;
        const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        const right =
          j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
        if (!right) continue;
        fillMark[s]!++;
        fillMark[e]!--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillMark[c]!;
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  /** Count a line's consistent placements, capped at `cap` (cheap DP, no allocation). */
  countPlacements(line: Int8Array, clue: number[], cap: number): number {
    const L = line.length;
    const k = clue.length;
    const eb = this.emptyBefore;
    const fb = this.filledBefore;
    eb[0] = 0;
    fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (line[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (line[i] === FILLED ? 1 : 0);
    }
    // cnt[j * (L+1) + i]: placements of blocks 0..j-1 inside [0, i), capped.
    const W1 = L + 1;
    const cnt = this.cnt;
    for (let i = 0; i <= L; i++) cnt[i] = fb[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1]!;
      const base = j * W1;
      const prev = (j - 1) * W1;
      cnt[base] = 0;
      for (let i = 1; i <= L; i++) {
        let c = line[i - 1] !== FILLED ? cnt[base + i - 1]! : 0;
        const s = i - len;
        if (s >= 0 && eb[i]! - eb[s]! === 0) {
          if (j === 1) {
            if (fb[s] === 0) c += cnt[s]!;
          } else if (s >= 1 && line[s - 1] !== FILLED) {
            c += cnt[prev + s - 1]!;
          }
        }
        cnt[base + i] = c > cap ? cap : c;
      }
    }
    return cnt[k * W1 + L]!;
  }

  /** Enumerate a line's consistent placements as block-start arrays, at most `cap` of them. */
  enumPlacements(line: Int8Array, clue: number[], cap: number): Placement[] {
    const L = line.length;
    const k = clue.length;
    const eb = this.emptyBefore;
    const fb = this.filledBefore;
    eb[0] = 0;
    fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (line[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (line[i] === FILLED ? 1 : 0);
    }
    const suffix = this.suffixLen;
    suffix[k] = 0;
    for (let j = k - 1; j >= 0; j--) suffix[j] = suffix[j + 1]! + clue[j]!;
    const starts = this.starts;
    const out: Placement[] = [];
    const place = (j: number, pos: number): void => {
      if (out.length >= cap) return;
      if (j === k) {
        // Nothing after the last block may be filled. pos can be L+1 when the
        // last block ends exactly at the line's end.
        if (pos > L || fb[L]! - fb[pos]! === 0) out.push(starts.slice());
        return;
      }
      const len = clue[j]!;
      // Blocks j..k-1 plus the separators between them need this much room.
      const need = suffix[j]! + (k - 1 - j);
      for (let s = pos; s + need <= L; s++) {
        // The gap before this block must hold no filled cell; a filled cell in
        // the gap also rules out every later start, so stop.
        if (fb[s]! - fb[pos]! > 0) break;
        if (eb[s + len]! - eb[s]! > 0) continue; // an empty cell inside the block
        if (s + len < L && line[s + len] === FILLED) continue; // the cell right after a block must stay empty
        starts[j] = s;
        place(j + 1, s + len + 1);
        if (out.length >= cap) return;
      }
    };
    place(0, 0);
    return out;
  }

  /** Expand block starts into a full line image (FILLED in blocks, EMPTY elsewhere). */
  private placementImage(starts: Int16Array, clue: number[], out: Int8Array): void {
    const L = out.length;
    for (let i = 0; i < L; i++) out[i] = EMPTY;
    for (let j = 0; j < clue.length; j++) {
      const s = starts[j]!;
      const len = clue[j]!;
      for (let c = s; c < s + len; c++) out[c] = FILLED;
    }
  }

  /**
   * Line solving to a fixed point on `grid` (changed in place). `seedRows` /
   * `seedCols` are the lines that start dirty (a child node inherits a fixed
   * point, so only the lines its branch touched can move); null means every
   * line. Returns 'solved' | 'stuck' | 'contradiction' | 'budget'.
   */
  propagate(grid: Int8Array, seedRows: number[] | null, seedCols: number[] | null): string {
    const { W, H } = this;
    const rowDirty = this.rowDirty;
    const colDirty = this.colDirty;
    rowDirty.fill(0);
    colDirty.fill(0);
    if (seedRows === null) rowDirty.fill(1);
    else for (const y of seedRows) rowDirty[y] = 1;
    if (seedCols === null) colDirty.fill(1);
    else for (const x of seedCols) colDirty[x] = 1;
    for (let more = true; more; ) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        const base = y * W;
        let unknown = 0;
        for (let x = 0; x < W; x++) if (grid[base + x] === UNKNOWN) unknown++;
        if (unknown === 0) continue;
        if (++this.work > this.budget) return 'budget';
        if (!this.solveLine(grid.subarray(base, base + W), this.rows[y]!, this.rowOut)) {
          return 'contradiction';
        }
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== grid[base + x]) {
            grid[base + x] = this.rowOut[x]!;
            colDirty[x] = 1;
            more = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        const buf = this.colBuf;
        let unknown = 0;
        for (let y = 0; y < H; y++) {
          buf[y] = grid[y * W + x]!;
          if (buf[y] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.budget) return 'budget';
        if (!this.solveLine(buf, this.cols[x]!, this.colOut)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== buf[y]) {
            grid[y * W + x] = this.colOut[y]!;
            rowDirty[y] = 1;
            more = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  /** Whether a grid with no unknown cell satisfies every clue. */
  verify(grid: Int8Array): boolean {
    const { W, H } = this;
    const same = (a: number[], b: number[]): boolean =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    const clueOf = (cells: Int8Array): number[] => {
      const out: number[] = [];
      let run = 0;
      for (const c of cells) {
        if (c === FILLED) run++;
        else if (run > 0) {
          out.push(run);
          run = 0;
        }
      }
      if (run > 0) out.push(run);
      return out;
    };
    for (let y = 0; y < H; y++) {
      if (!same(clueOf(grid.subarray(y * W, (y + 1) * W)), this.rows[y]!)) return false;
    }
    const col = new Int8Array(H);
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) col[y] = grid[y * W + x]!;
      if (!same(clueOf(col), this.cols[x]!)) return false;
    }
    return true;
  }

  /** Count the unknown cells of a row / column of `grid`. */
  private unknownInLine(grid: Int8Array, isRow: boolean, idx: number): number {
    const { W, H } = this;
    let n = 0;
    if (isRow) {
      const base = idx * W;
      for (let x = 0; x < W; x++) if (grid[base + x] === UNKNOWN) n++;
    } else {
      for (let y = 0; y < H; y++) if (grid[y * W + idx] === UNKNOWN) n++;
    }
    return n;
  }

  /** Copy one line of `grid` into a fresh array (rows are contiguous, columns are not). */
  private lineOf(grid: Int8Array, isRow: boolean, idx: number): Int8Array {
    const { W, H } = this;
    if (isRow) return grid.slice(idx * W, (idx + 1) * W);
    const out = new Int8Array(H);
    for (let y = 0; y < H; y++) out[y] = grid[y * W + idx]!;
    return out;
  }

  /** Write a placement image back onto one line of `grid`; returns the positions along the line that changed. */
  private applyPlacement(grid: Int8Array, isRow: boolean, idx: number, img: Int8Array): number[] {
    const { W, H } = this;
    const changed: number[] = [];
    if (isRow) {
      const base = idx * W;
      for (let x = 0; x < W; x++) {
        if (grid[base + x] !== img[x]) {
          grid[base + x] = img[x]!;
          changed.push(x);
        }
      }
    } else {
      for (let y = 0; y < H; y++) {
        if (grid[y * W + idx] !== img[y]) {
          grid[y * W + idx] = img[y]!;
          changed.push(y);
        }
      }
    }
    return changed;
  }

  /**
   * One trial of a cell's value: a copy of `grid` with the cell set, propagated
   * from the cell's row and column only. The trial gets its own small work cap
   * (`trialLimit` line solves); hitting that cap is inconclusive ('stuck'), and
   * the partial grid still holds only sound deductions. Hitting the puzzle's
   * own budget is 'budget'.
   */
  private trial(grid: Int8Array, cell: number, value: number, trialLimit: number): { status: string; grid: Int8Array } {
    const g = grid.slice();
    g[cell] = value;
    const y = (cell / this.W) | 0;
    const x = cell % this.W;
    const realBudget = this.budget;
    this.budget = Math.min(realBudget, this.work + trialLimit);
    const s = this.propagate(g, [y], [x]);
    this.budget = realBudget;
    if (s === 'budget' && this.work < realBudget) return { status: 'stuck', grid: g };
    return { status: s, grid: g };
  }

  /** The rows / columns holding a cell that differs between two grids. */
  private diffSeeds(before: Int8Array, after: Int8Array): { rows: number[]; cols: number[] } {
    const rows: number[] = [];
    const cols: number[] = [];
    const rowSeen = new Uint8Array(this.H);
    const colSeen = new Uint8Array(this.W);
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== after[i]) {
        const y = (i / this.W) | 0;
        const x = i % this.W;
        if (!rowSeen[y]) {
          rowSeen[y] = 1;
          rows.push(y);
        }
        if (!colSeen[x]) {
          colSeen[x] = 1;
          cols.push(x);
        }
      }
    }
    return { rows, cols };
  }

  /**
   * Probing on `grid` (a fixed point, changed in place): every unknown cell is
   * tried filled and empty; a value that contradicts is ruled out, and the
   * cells both trials agree on are kept. Deductions are applied as they are
   * found and the scan continues (no restart); a pass ends with one
   * re-propagation, and passes repeat while deductions are found. Returns
   * 'solved' | 'stuck' | 'contradiction' | 'budget'; on 'stuck' the grid is
   * still a fixed point.
   */
  probe(grid: Int8Array, maxTrials: number): string {
    let trials = 0;
    for (let pass = 0; pass < 6; pass++) {
      let deduced = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (trials + 2 > maxTrials) return 'stuck';
        const a = this.trial(grid, cell, FILLED, 120);
        trials++;
        if (a.status === 'budget') return 'budget';
        if (a.status === 'solved') {
          this.solution = a.grid;
          return 'solved';
        }
        const b = this.trial(grid, cell, EMPTY, 120);
        trials++;
        if (b.status === 'budget') return 'budget';
        if (b.status === 'solved') {
          this.solution = b.grid;
          return 'solved';
        }
        if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
        if (a.status === 'contradiction' || b.status === 'contradiction') {
          // The surviving trial's grid is a fixed point: adopt it wholesale.
          grid.set(a.status === 'contradiction' ? b.grid : a.grid);
          deduced = true;
          continue;
        }
        // Both trials stuck: adopt the cells both trials agree on.
        const before = grid.slice();
        let agreed = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            agreed = true;
          }
        }
        if (agreed) {
          const seeds = this.diffSeeds(before, grid);
          const s = this.propagate(grid, seeds.rows, seeds.cols);
          if (s === 'solved') {
            this.solution = grid;
            return 'solved';
          }
          if (s === 'budget') return 'budget';
          if (s === 'contradiction') return 'contradiction';
          deduced = true;
        }
      }
      if (!deduced) return 'stuck';
    }
    return 'stuck';
  }

  /**
   * Depth-first search for a solution; the grid found is kept in this.solution.
   * seedRows/seedCols are the lines the parent's branch touched (null: every line).
   */
  dfs(grid: Int8Array, seedRows: number[] | null, seedCols: number[] | null, depth: number): boolean {
    if (this.aborted || this.solution) return this.solution !== null;
    if (++this.nodes > this.nodeBudget) {
      this.aborted = true;
      return false;
    }
    const status = this.propagate(grid, seedRows, seedCols);
    if (status === 'solved') {
      this.solution = grid;
      return true;
    }
    if (status !== 'stuck') {
      if (status === 'budget') this.aborted = true;
      return false;
    }
    // Probing (try every unknown cell both ways) is the search's main pruning
    // tool: it is run at every node, with a trial cap that shrinks with depth,
    // because a branch that probing cannot refute is usually a good branch.
    if (depth <= PROBE_DEPTH) {
      const ps = this.probe(grid, depth === 0 ? 9000 : depth === 1 ? 4000 : 1500);
      if (ps === 'solved') return true;
      if (ps === 'contradiction') return false;
      if (ps === 'budget') {
        this.aborted = true;
        return false;
      }
      // 'stuck': the grid may have gained deductions and is still a fixed point.
    }

    // Branch choice: among the lines with the fewest unknown cells, take the
    // one with the fewest consistent placements (capped enumeration).
    const CAP = 64;
    const CANDIDATES = 10;
    const byUnk = (a: { unk: number; isRow: boolean; idx: number }, b: { unk: number; isRow: boolean; idx: number }): number =>
      a.unk - b.unk || (a.isRow === b.isRow ? a.idx - b.idx : a.isRow ? -1 : 1);
    // Collect every unsolved line, sort once, keep the fewest-unknown ones:
    // the same ten the incremental version kept, without re-sorting per line.
    const cand: { isRow: boolean; idx: number; unk: number }[] = [];
    for (let y = 0; y < this.H; y++) {
      const unk = this.unknownInLine(grid, true, y);
      if (unk > 0) cand.push({ isRow: true, idx: y, unk });
    }
    for (let x = 0; x < this.W; x++) {
      const unk = this.unknownInLine(grid, false, x);
      if (unk > 0) cand.push({ isRow: false, idx: x, unk });
    }
    cand.sort(byUnk);
    const top = cand.slice(0, CANDIDATES);

    // Rank candidates by their placement count (cheap capped DP); enumerate
    // placements only for the winning line.
    let best: { isRow: boolean; idx: number; count: number } | null = null;
    for (const c of top) {
      const line = this.lineOf(grid, c.isRow, c.idx);
      const clue = c.isRow ? this.rows[c.idx]! : this.cols[c.idx]!;
      const count = this.countPlacements(line, clue, CAP + 1);
      if (!best || count < best.count) {
        best = { isRow: c.isRow, idx: c.idx, count };
        if (count <= 2) break;
      }
    }
    if (!best || best.count === 0) return false; // no consistent placement: cannot happen after propagation
    const bestLine = this.lineOf(grid, best.isRow, best.idx);
    const bestClue = best.isRow ? this.rows[best.idx]! : this.cols[best.idx]!;
    const placements = this.enumPlacements(bestLine, bestClue, CAP);
    const capped = best.count > CAP;

    if (!capped) {
      // Branch on the whole line: try each placement in turn. Only the lines
      // crossing a changed cell can move, so seed just those.
      for (const p of placements) {
        const child = grid.slice();
        this.placementImage(p, bestClue, this.img);
        const changed = this.applyPlacement(child, best.isRow, best.idx, this.img);
        if (this.dfs(child, best.isRow ? [] : changed, best.isRow ? changed : [], depth + 1)) return true;
        if (this.aborted) return false;
      }
      return false;
    }

    // Too many placements: branch on one cell of the line, the one whose
    // filled share over the sampled placements is closest to a half, trying
    // the majority value first.
    const line = bestLine;
    const L = line.length;
    const filled = this.fillCount;
    for (let i = 0; i < L; i++) filled[i] = 0;
    for (const p of placements) {
      for (let j = 0; j < bestClue.length; j++) {
        const s = p[j]!;
        const len = bestClue[j]!;
        for (let c = s; c < s + len; c++) filled[c]!++;
      }
    }
    let cell = -1;
    let cellScore = Infinity;
    let cellFirst: number = FILLED;
    const n = placements.length;
    for (let i = 0; i < L; i++) {
      if (line[i] !== UNKNOWN) continue;
      const share = filled[i]! / n;
      const score = Math.abs(share - 0.5);
      if (score < cellScore) {
        cellScore = score;
        cell = i;
        cellFirst = share >= 0.5 ? FILLED : EMPTY;
      }
    }
    if (cell < 0) return false;
    const y = best.isRow ? best.idx : cell;
    const x = best.isRow ? cell : best.idx;
    for (const v of [cellFirst, cellFirst === FILLED ? EMPTY : FILLED]) {
      const child = grid.slice();
      child[y * this.W + x] = v;
      if (this.dfs(child, [y], [x], depth + 1)) return true;
      if (this.aborted) return false;
    }
    return false;
  }

  /** Solve the puzzle; returns the grid (unknown cells left as UNKNOWN on failure). */
  solve(): { grid: Int8Array; solved: boolean; status: string } {
    const grid = new Int8Array(this.W * this.H);
    this.dfs(grid, null, null, 0);
    if (this.solution) return { grid: this.solution, solved: true, status: 'solved' };
    return { grid, solved: false, status: this.aborted ? 'budget' : 'stuck' };
  }
}

// ---- driver -----------------------------------------------------------------

/** Line-solve budget for one puzzle, by its cell count. */
function budgetFor(cells: number): number {
  if (cells <= 900) return 80000;
  if (cells <= 2600) return 200000;
  // Big puzzles (60-70 a side): even 3,000,000 line solves did not crack i007
  // in testing, so a large budget only burns wall time. Cap them so the whole
  // set stays well inside the 60 s wall.
  return 180000;
}

const PROBE_DEPTH = 1000000; // probe at every node; the trial cap, not the depth, limits it

const GLOBAL_WORK = 1440000; // line solves across the whole set, deterministic

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  let totalWork = 0;
  for (const id of readdirSync(I).sort()) {
    const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    const cells = puzzle.width * puzzle.height;
    // Share the remaining global budget fairly: never starve the puzzles left.
    const left = 10 - Number(id.slice(1)) + 1;
    let budget = budgetFor(cells);
    const fairShare = Math.max(2000, Math.floor((GLOBAL_WORK - totalWork) / Math.max(1, left)));
    if (budget > fairShare) budget = fairShare;
    const solver = new Solver(puzzle, budget, 400000);
    const { grid, solved, status } = solver.solve();
    totalWork += solver.work;
    const rows: string[] = [];
    for (let y = 0; y < puzzle.height; y++) {
      let line = '';
      for (let x = 0; x < puzzle.width; x++) {
        line += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
      }
      rows.push(line);
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), rows.join('\n') + '\n');
    console.error(`${id} ${puzzle.width}x${puzzle.height} ${solved ? 'solved' : status} work=${solver.work} nodes=${solver.nodes}`);
  }
}

main();
