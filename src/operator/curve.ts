import { digest } from "../contract.js";
import { allocateTable, populateTable, tableBox } from "./kernels.js";
import { PROBABILITY_SCALE } from "./kernels.js";
import { interpolateTick, isCurveQuestion } from "./layout.js";
import type { CurveItem, Layout, CurveSpec, Page, Rect } from "./layout.js";

/**
 * 曲线题算子。
 *
 * 一条曲线就是横跨版式声明的有效横轴区间、按列取一个纵坐标状态的单一链：
 *  - 每列每个候选行用局部核心概率质量减去版式纸面范围估计的网格/纸面背景；
 *  - 全局 Viterbi 动态规划保证相邻列位移不超过 maxStep，连续性与累计支持
 *    始终按同一条链计算（不按条带各找一线再拼接）；
 *  - 显式 null/出界的列记为未知列，只允许跨过长不超过 maxGap 的连续未知段；
 *    扫描完整但响应低的列仍是普通观测列，不能当作缺口跳过；
 *  - 在累积证据与最优链相差不超过 evidenceMargin 的走廊内枚举不同判分签名，
 *    只有分值不同才进入人工复核；同分不同画法直接按该分值定分；
 *  - 人工锚点是对同一模型施加的经过约束，重新计算仍通过的候选与判分。
 */

export interface CurvePoint {
  /** 参考画布像素列。 */
  x: number;
  /** 参考画布像素行（屏幕坐标，向下增大）。 */
  y: number;
}

export type CurveReason =
  | "curve_ambiguous"
  | "curve_occlusion"
  | "curve_evidence"
  | "curve_resource";

export interface CurveItemResult {
  id: string;
  type: CurveItem["type"];
  points: number;
  satisfied: boolean;
  /** 该项目所用观测列是否都有有效数据（未知遮挡列会使项目不可证明）。 */
  supported: boolean;
  /** 读数：该位置纵坐标的数学坐标值；趋势：区间端点纵坐标变化量。 */
  observed: number;
  expectation: string;
}

export interface CurveGrade {
  score: number;
  total: number;
  signature: string;
  satisfiedItems: string[];
  items: CurveItemResult[];
}

export interface CurveCandidate {
  signature: string;
  score: number;
  total: number;
  satisfiedItems: string[];
  evidence: number;
  evidenceGap: number;
  /** 判分位置与分叉位置的稀疏轨迹点，用于复核展示与锚点定位。 */
  representative: CurvePoint[];
  /** 仅最佳证据候选保存逐列轨迹；其他候选不保存完整坐标历史。 */
  trace?: CurvePoint[];
}

export interface CurveColumnInfo {
  x: number;
  unknown: boolean;
  maxWeight: number;
  chosenY: number;
  chosenWeight: number;
}

export interface CurveUnknownRun {
  x0: number;
  x1: number;
  length: number;
}

export interface CurveAnchorSuggestion {
  x: number;
  y: number;
  weight: number;
  /** 经过该位置附近的候选读法签名。 */
  signatures: string[];
  /** 这些读法对应的分值。 */
  scores: number[];
  /** 该位置能否把候选收敛到单一分值。 */
  resolving: boolean;
}

export type CurveAnchorVerdict = "sufficient" | "insufficient" | "unsupported";

export interface CurveAnchorReport {
  verdict: CurveAnchorVerdict;
  anchor: CurvePoint;
  reason: string | null;
  supported: boolean;
  compatibleSignatures: string[];
  compatibleScores: number[];
  grade: CurveGrade | null;
  suggestions: CurveAnchorSuggestion[];
  /** 比老师所选位置更有辨识力且确实可见的区域。 */
  betterSuggestions: CurveAnchorSuggestion[];
}

export interface CurveResult {
  schema: "curve-evidence-v1";
  columns: number;
  rows: number;
  xStart: number;
  xEnd: number;
  backgroundMean: number | null;
  unknownRuns: CurveUnknownRun[];
  maxGapAllowed: number;
  gapViolation: CurveUnknownRun | null;
  margin: number;
  bestEvidence: number;
  best: CurveCandidate;
  candidates: CurveCandidate[];
  grade: CurveGrade;
  /** 余量内是否存在不同的判分签名（画法不同）。 */
  readingDiverse: boolean;
  /** 余量内是否存在不同分值的有效判分结果。 */
  scoreDiverse: boolean;
  status: "graded" | "review";
  reasons: CurveReason[];
  columnEvidence: CurveColumnInfo[];
  suggestions: CurveAnchorSuggestion[];
  enumerationTruncated: boolean;
  exploredPaths: number;
}

export interface RectPool {
  (rect: Rect): { count: number; sum: number };
  readonly scratchBytes: number;
}

export const MAX_FORCED_STATES_PER_COLUMN = 8;
export const MAX_EXPLORED_PATHS = 96;
export const MAX_SUGGESTIONS = 4;
const VISIBILITY_WEIGHT_EPS = 0.05;
const SCORE_EPS = 1e-9;

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** 参考坐标矩形加页面偏移后裁剪到输入页面，与几何窗口同一映射约定。 */
export function mapRectToPage(rect: Rect, page: Page): Rect {
  const bound = (value: number, offset: number, limit: number): number =>
    Math.max(0, Math.min(limit, value + offset));
  return {
    x0: bound(rect.x0, page.dx, page.width),
    x1: bound(rect.x1, page.dx, page.width),
    y0: bound(rect.y0, page.dy, page.height),
    y1: bound(rect.y1, page.dy, page.height),
  };
}

export function createRectPool(page: Page): RectPool {
  const tables = allocateTable(page.width, page.height);
  populateTable(tables, page, 0, page.height);
  const query = (rect: Rect) => tableBox(tables, rect);
  return Object.assign(query, {
    scratchBytes: (page.width + 1) * (page.height + 1) * 12,
  }) as RectPool;
}

export interface CurveBudget {
  visits: number;
  scratchBytes: number;
}

/** 曲线归约的工作量与临时表预算，计入整批累计接纳。 */
export function curveBudget(layout: Layout, page: Page): CurveBudget {
  const specs = layout.questions.filter(isCurveQuestion).map(question => question.curve);
  if (!specs.length) {
    return { visits: 0, scratchBytes: 0 };
  }
  let visits = page.width * page.height;
  let scratchBytes = (page.width + 1) * (page.height + 1) * 12;
  for (const spec of specs) {
    const { n, h } = domainSize(spec);
    const windowWidth = 2 * spec.maxStep + 1;
    visits += n * 8; // 每列背景带角点查询
    visits += n * h * 8; // 每个候选核心的积分表角点查询
    visits += 2 * n * h * windowWidth; // 前向与反向转移比较
    visits += MAX_EXPLORED_PATHS * n; // 候选路径重建
    scratchBytes += 28 * n * h; // W/F/G 三个 Float64 与 bp Int32
  }
  return { visits, scratchBytes };
}

function domainSize(spec: CurveSpec): { xStart: number; xEnd: number; n: number; h: number } {
  const xStart = Math.round(interpolateTick(spec.xTicks, spec.passX.from, "value", "at"));
  const xEnd = Math.round(interpolateTick(spec.xTicks, spec.passX.to, "value", "at"));
  return { xStart, xEnd, n: Math.max(1, xEnd - xStart), h: spec.plot.y1 - spec.plot.y0 };
}

function yCoordinateAt(spec: CurveSpec, yRef: number): number {
  return interpolateTick(spec.yTicks, yRef, "at", "value");
}

function xColumnAt(spec: CurveSpec, value: number, xStart: number, n: number): number {
  const pixel = Math.round(interpolateTick(spec.xTicks, value, "value", "at"));
  return Math.max(0, Math.min(n - 1, pixel - xStart));
}

interface ModelPath {
  signature: string;
  score: number;
  evidence: number;
  path: number[];
}

interface CurveModel {
  spec: CurveSpec;
  n: number;
  h: number;
  xStart: number;
  xEnd: number;
  w: Float64Array;
  f: Float64Array;
  g: Float64Array;
  back: Int32Array;
  unknown: boolean[];
  unknownRuns: CurveUnknownRun[];
  gapViolation: CurveUnknownRun | null;
  backgroundMean: number | null;
  bestEvidence: number;
  bestPath: number[];
  paths: ModelPath[];
  result: CurveResult;
}

function gradePath(
  spec: CurveSpec,
  path: readonly number[],
  unknown: readonly boolean[],
  xStart: number,
): CurveGrade {
  const items: CurveItemResult[] = spec.items.map(item => {
    if (item.type === "reading") {
      const column = xColumnAt(spec, item.at, xStart, path.length);
      const yRef = spec.plot.y0 + path[column];
      const observed = round6(yCoordinateAt(spec, yRef));
      const supported = !unknown[column];
      const satisfied = supported
        && observed >= item.yMin - spec.gradeTolerance
        && observed <= item.yMax + spec.gradeTolerance;
      return {
        id: item.id,
        type: "reading",
        points: item.points,
        satisfied,
        supported,
        observed,
        expectation: `纵坐标 ∈ [${item.yMin}, ${item.yMax}]（容差 ${spec.gradeTolerance}）`,
      };
    }
    const a = xColumnAt(spec, item.from, xStart, path.length);
    const b = xColumnAt(spec, item.to, xStart, path.length);
    const yAt = (column: number) => yCoordinateAt(spec, spec.plot.y0 + path[column]);
    const startValue = yAt(a);
    const endValue = yAt(b);
    const delta = round6(endValue - startValue);
    let satisfied = false;
    if (item.direction === "up") {
      satisfied = delta > spec.gradeTolerance;
    } else if (item.direction === "down") {
      satisfied = delta < -spec.gradeTolerance;
    } else if (item.direction === "flat") {
      satisfied = Math.abs(delta) <= spec.gradeTolerance;
    } else {
      const rowUnit = Math.min(
        ...spec.yTicks.slice(1).map((tick, index) =>
          Math.abs(tick.value - spec.yTicks[index].value) / Math.max(1, Math.abs(tick.at - spec.yTicks[index].at))),
      );
      const eps = rowUnit * 0.75;
      let monotone = true;
      for (let column = a + 1; column <= b; column++) {
        if (unknown[column]) {
          continue;
        }
        const step = yAt(column) - yAt(column - 1);
        if (item.direction === "nondecreasing" && step < -eps) {
          monotone = false;
          break;
        }
        if (item.direction === "nonincreasing" && step > eps) {
          monotone = false;
          break;
        }
      }
      satisfied = monotone;
    }
    const supported = !unknown[a] && !unknown[b];
    return {
      id: item.id,
      type: "trend",
      points: item.points,
      satisfied: satisfied && supported,
      supported,
      observed: delta,
      expectation: `方向 ${item.direction}（端点变化 ${delta}，容差 ${spec.gradeTolerance}）`,
    };
  });
  const satisfiedItems = items.filter(item => item.satisfied).map(item => item.id);
  const signature = items.map(item => (item.satisfied ? "1" : "0")).join("");
  const score = items.reduce((sum, item) => sum + (item.satisfied ? item.points : 0), 0);
  const total = items.reduce((sum, item) => sum + item.points, 0);
  return { score, total, signature, satisfiedItems, items };
}

function reconstructPrefix(back: Int32Array, n: number, h: number, endColumn: number, endJ: number): number[] {
  const path = new Array<number>(n);
  let j = endJ;
  for (let x = endColumn; x >= 0; x--) {
    path[x] = j;
    if (x > 0) {
      j = back[x * h + j];
      if (j < 0) {
        throw new Error("曲线 DP 回溯指针缺失");
      }
    }
  }
  return path;
}

function reconstructSuffix(g: Float64Array, n: number, h: number, startColumn: number, startJ: number, step: number): number[] {
  const path = new Array<number>(n);
  let j = startJ;
  path[startColumn] = j;
  for (let x = startColumn; x < n - 1; x++) {
    let bestK = -1;
    let bestValue = -Infinity;
    const low = Math.max(0, j - step);
    const high = Math.min(h - 1, j + step);
    for (let k = low; k <= high; k++) {
      const value = g[(x + 1) * h + k];
      if (value > bestValue + SCORE_EPS) {
        bestValue = value;
        bestK = k;
      }
    }
    if (bestK < 0) {
      throw new Error("曲线反向 DP 缺少可行后继");
    }
    j = bestK;
    path[x + 1] = j;
  }
  return path;
}

function sparseRepresentative(
  spec: CurveSpec,
  xStart: number,
  path: readonly number[],
  keyColumns: readonly number[],
): CurvePoint[] {
  const points: CurvePoint[] = [];
  const seen = new Set<number>();
  for (const column of keyColumns) {
    if (column < 0 || column >= path.length || seen.has(column)) {
      continue;
    }
    seen.add(column);
    points.push({ x: xStart + column, y: spec.plot.y0 + path[column] });
  }
  return points;
}

function keyColumnsFor(spec: CurveSpec, xStart: number, n: number): number[] {
  const columns = new Set<number>([0, n - 1]);
  for (const item of spec.items) {
    if (item.type === "reading") {
      columns.add(xColumnAt(spec, item.at, xStart, n));
    } else {
      const a = xColumnAt(spec, item.from, xStart, n);
      const b = xColumnAt(spec, item.to, xStart, n);
      columns.add(a);
      columns.add(b);
      columns.add(Math.round((a + b) / 2));
      columns.add(Math.round((a + 2 * b) / 3));
      columns.add(Math.round((2 * a + b) / 3));
    }
  }
  return [...columns].filter(column => column >= 0 && column < n).sort((a, b) => a - b);
}

function buildModel(spec: CurveSpec, page: Page, pool: RectPool): CurveModel {
  const { xStart, xEnd, n, h } = domainSize(spec);
  const backgroundPool = pool(mapRectToPage(spec.background, page));
  const backgroundMean = backgroundPool.count > 0
    ? backgroundPool.sum / backgroundPool.count / PROBABILITY_SCALE
    : null;
  const bg = backgroundMean ?? 0;

  const w = new Float64Array(n * h);
  const unknown: boolean[] = new Array(n).fill(false);
  const unknownRuns: CurveUnknownRun[] = [];
  for (let ix = 0; ix < n; ix++) {
    const x = xStart + ix;
    const strip = pool(mapRectToPage({ x0: x, x1: x + 1, y0: spec.plot.y0, y1: spec.plot.y1 }, page));
    if (strip.count === 0) {
      unknown[ix] = true;
    }
    if (unknown[ix]) {
      continue; // 未知列没有任何节点证据，权重保持 0。
    }
    for (let j = 0; j < h; j++) {
      const y = spec.plot.y0 + j;
      const core = pool(mapRectToPage({
        x0: x - spec.coreRadius,
        y0: y - spec.coreRadius,
        x1: x + spec.coreRadius + 1,
        y1: y + spec.coreRadius + 1,
      }, page));
      const coreMean = core.count > 0 ? core.sum / core.count / PROBABILITY_SCALE : 0;
      w[ix * h + j] = round6(coreMean - bg);
    }
  }
  for (let ix = 0; ix < n; ) {
    if (!unknown[ix]) {
      ix++;
      continue;
    }
    const start = ix;
    while (ix < n && unknown[ix]) {
      ix++;
    }
    unknownRuns.push({ x0: xStart + start, x1: xStart + ix - 1, length: ix - start });
  }
  const gapViolation = unknownRuns.find(run => run.length > spec.maxGap) ?? null;

  // 前向 Viterbi：f[x][j] 为到达 (x,j) 的最大累积证据。
  const f = new Float64Array(n * h);
  const back = new Int32Array(n * h).fill(-1);
  let previous = new Float64Array(h);
  for (let ix = 0; ix < n; ix++) {
    const current = new Float64Array(h);
    for (let j = 0; j < h; j++) {
      const weight = w[ix * h + j];
      if (ix === 0) {
        current[j] = weight;
        continue;
      }
      const low = Math.max(0, j - spec.maxStep);
      const high = Math.min(h - 1, j + spec.maxStep);
      let bestK = low;
      let bestValue = previous[low];
      for (let k = low + 1; k <= high; k++) {
        if (previous[k] > bestValue + SCORE_EPS) {
          bestValue = previous[k];
          bestK = k;
        }
      }
      current[j] = weight + bestValue;
      back[ix * h + j] = bestK;
    }
    f.set(current, ix * h);
    previous = current;
  }
  let endJ = 0;
  let bestEvidence = previous[0];
  for (let j = 1; j < h; j++) {
    if (previous[j] > bestEvidence + SCORE_EPS) {
      bestEvidence = previous[j];
      endJ = j;
    }
  }
  const bestPath = reconstructPrefix(back, n, h, n - 1, endJ);

  // 反向 DP：g[x][j] 为从 (x,j) 出发的最大后续累积证据。
  const g = new Float64Array(n * h);
  for (let ix = n - 1; ix >= 0; ix--) {
    for (let j = 0; j < h; j++) {
      const weight = w[ix * h + j];
      if (ix === n - 1) {
        g[ix * h + j] = weight;
        continue;
      }
      const low = Math.max(0, j - spec.maxStep);
      const high = Math.min(h - 1, j + spec.maxStep);
      let bestNext = -Infinity;
      for (let k = low; k <= high; k++) {
        bestNext = Math.max(bestNext, g[(ix + 1) * h + k]);
      }
      g[ix * h + j] = weight + bestNext;
    }
  }

  const model: CurveModel = {
    spec, n, h, xStart, xEnd, w, f, g, back, unknown, unknownRuns, gapViolation,
    backgroundMean, bestEvidence: round6(bestEvidence), bestPath, paths: [],
    result: undefined as unknown as CurveResult,
  };

  const keyColumns = keyColumnsFor(spec, xStart, n);
  const bySignature = new Map<string, ModelPath>();
  let exploredPaths = 0;
  let enumerationTruncated = false;

  const consider = (path: number[], evidence: number): void => {
    const grade = gradePath(spec, path, unknown, xStart);
    exploredPaths++;
    const existing = bySignature.get(grade.signature);
    if (!existing || evidence > existing.evidence + SCORE_EPS) {
      bySignature.set(grade.signature, { signature: grade.signature, score: grade.score, evidence: round6(evidence), path });
    }
  };

  consider(bestPath, bestEvidence);

  outer: for (const column of keyColumns) {
    const alternatives: { j: number; through: number }[] = [];
    for (let j = 0; j < h; j++) {
      const through = f[column * h + j] + g[column * h + j] - w[column * h + j];
      if (bestEvidence - through <= spec.evidenceMargin + SCORE_EPS) {
        alternatives.push({ j, through });
      }
    }
    alternatives.sort((a, b) => b.through - a.through || a.j - b.j);
    let taken = 0;
    for (const alternative of alternatives) {
      if (alternative.j === bestPath[column]) {
        continue;
      }
      if (taken >= MAX_FORCED_STATES_PER_COLUMN) {
        // 该列只证明了证据最强的若干替代状态；是否影响判分需保留资源待核信号。
        enumerationTruncated = true;
        break;
      }
      if (exploredPaths >= MAX_EXPLORED_PATHS) {
        enumerationTruncated = true;
        break outer;
      }
      const prefix = reconstructPrefix(back, n, h, column, alternative.j);
      const suffix = reconstructSuffix(g, n, h, column, alternative.j, spec.maxStep);
      const path = prefix;
      for (let ix = column + 1; ix < n; ix++) {
        path[ix] = suffix[ix];
      }
      consider(path, alternative.through);
      taken++;
    }
  }

  const entries = [...bySignature.values()].sort(
    (a, b) => b.evidence - a.evidence || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0),
  );
  model.paths = entries;
  const grades = new Map<string, CurveGrade>();
  for (const entry of entries) {
    grades.set(entry.signature, gradePath(spec, entry.path, unknown, xStart));
  }
  const bestGrade = gradePath(spec, bestPath, unknown, xStart);
  const bestSignature = bestGrade.signature;

  const toCandidate = (entry: ModelPath, grade: CurveGrade): CurveCandidate => ({
    signature: entry.signature,
    score: grade.score,
    total: grade.total,
    satisfiedItems: grade.satisfiedItems,
    evidence: entry.evidence,
    evidenceGap: round6(Math.max(0, bestEvidence - entry.evidence)),
    representative: sparseRepresentative(spec, xStart, entry.path, keyColumns),
  });
  // 只有最佳证据曲线保存完整逐列轨迹；其余候选只保留判分位置的稀疏点。
  const bestCandidate: CurveCandidate = {
    ...toCandidate(
      entries.find(entry => entry.signature === bestSignature) ?? {
        signature: bestSignature,
        score: bestGrade.score,
        evidence: round6(bestEvidence),
        path: bestPath,
      },
      bestGrade,
    ),
    evidence: round6(bestEvidence),
    evidenceGap: 0,
    representative: sparseRepresentative(spec, xStart, bestPath, keyColumns),
    trace: bestPath.map((j, ix) => ({ x: xStart + ix, y: spec.plot.y0 + j })),
  };
  const candidates = entries.map(entry => toCandidate(entry, grades.get(entry.signature)!));

  const scoreSet = new Set(entries.map(entry => grades.get(entry.signature)!.score));
  const readingDiverse = entries.length > 1;
  const scoreDiverse = scoreSet.size > 1;

  const columnEvidence: CurveColumnInfo[] = [];
  for (let ix = 0; ix < n; ix++) {
    let maxWeight = 0;
    for (let j = 0; j < h; j++) {
      maxWeight = Math.max(maxWeight, w[ix * h + j]);
    }
    columnEvidence.push({
      x: xStart + ix,
      unknown: unknown[ix],
      maxWeight: round6(maxWeight),
      chosenY: spec.plot.y0 + bestPath[ix],
      chosenWeight: round6(w[ix * h + bestPath[ix]]),
    });
  }

  const suggestions = buildSuggestions(spec, model, keyColumns, entries);

  const reasons: CurveReason[] = [];
  if (gapViolation) {
    reasons.push("curve_occlusion");
  }
  const unsupportedItems = bestGrade.items.filter(item => !item.supported);
  if (backgroundMean === null || unsupportedItems.length > 0) {
    reasons.push("curve_evidence");
  }
  if (scoreDiverse) {
    reasons.push("curve_ambiguous");
  }
  if (enumerationTruncated) {
    reasons.push("curve_resource");
  }
  const status: CurveResult["status"] = reasons.length ? "review" : "graded";

  const result: CurveResult = {
    schema: "curve-evidence-v1",
    columns: n,
    rows: h,
    xStart,
    xEnd,
    backgroundMean: backgroundMean === null ? null : round6(backgroundMean),
    unknownRuns,
    maxGapAllowed: spec.maxGap,
    gapViolation,
    margin: spec.evidenceMargin,
    bestEvidence: round6(bestEvidence),
    best: bestCandidate,
    candidates,
    grade: bestGrade,
    readingDiverse,
    scoreDiverse,
    status,
    reasons,
    columnEvidence,
    suggestions,
    enumerationTruncated,
    exploredPaths,
  };
  model.result = result;
  return model;
}

function buildSuggestions(
  spec: CurveSpec,
  model: CurveModel,
  keyColumns: readonly number[],
  paths: readonly ModelPath[],
): CurveAnchorSuggestion[] {
  if (paths.length < 2) {
    return [];
  }
  const suggestions: CurveAnchorSuggestion[] = [];
  const seen = new Set<string>();
  for (const column of keyColumns) {
    const ranked: { j: number; through: number; weight: number }[] = [];
    for (let j = 0; j < model.h; j++) {
      const weight = model.w[column * model.h + j];
      const through = model.f[column * model.h + j] + model.g[column * model.h + j] - weight;
      if (model.bestEvidence - through <= spec.evidenceMargin + SCORE_EPS && weight >= VISIBILITY_WEIGHT_EPS) {
        ranked.push({ j, through, weight });
      }
    }
    ranked.sort((a, b) => b.weight - a.weight || b.through - a.through || a.j - b.j);
    for (const state of ranked.slice(0, MAX_FORCED_STATES_PER_COLUMN)) {
      const x = model.xStart + column;
      const y = spec.plot.y0 + state.j;
      const key = `${x}:${y}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const signatures: string[] = [];
      const scores = new Set<number>();
      for (const candidate of paths) {
        if (Math.abs(candidate.path[column] - state.j) <= spec.anchorRadius) {
          signatures.push(candidate.signature);
          const grade = gradePath(spec, candidate.path, model.unknown, model.xStart);
          scores.add(grade.score);
        }
      }
      if (signatures.length === 0) {
        continue;
      }
      suggestions.push({
        x,
        y,
        weight: round6(state.weight),
        signatures,
        scores: [...scores].sort((a, b) => a - b),
        resolving: scores.size === 1 && signatures.length === 1,
      });
    }
  }
  suggestions.sort((a, b) => Number(b.resolving) - Number(a.resolving)
    || a.signatures.length - b.signatures.length
    || b.weight - a.weight);
  return suggestions.slice(0, MAX_SUGGESTIONS);
}

export function analyzeCurve(spec: CurveSpec, page: Page, pool?: RectPool): CurveResult {
  const rectPool = pool ?? createRectPool(page);
  return buildModel(spec, page, rectPool).result;
}

/** 用老师选定的可见位置重新施加锚点约束，返回仍通过的候选与判分结论。 */
export function evaluateCurveAnchor(
  spec: CurveSpec,
  page: Page,
  anchor: CurvePoint,
  pool?: RectPool,
): CurveAnchorReport {
  const rectPool = pool ?? createRectPool(page);
  const model = buildModel(spec, page, rectPool);
  const { n, h, xStart } = model;
  const base: CurveAnchorReport = {
    verdict: "unsupported",
    anchor: { x: anchor.x, y: anchor.y },
    reason: null,
    supported: false,
    compatibleSignatures: [],
    compatibleScores: [],
    grade: null,
    suggestions: model.result.suggestions,
    betterSuggestions: [],
  };
  if (!Number.isInteger(anchor.x) || !Number.isInteger(anchor.y)) {
    base.reason = "锚点坐标必须是整数像素位置";
    return base;
  }
  const column = anchor.x - xStart;
  const row = anchor.y - spec.plot.y0;
  if (column < 0 || column >= n || row < 0 || row >= h) {
    base.reason = "锚点不在该题有效横轴区间的作图区内，不能借用其他位置的证据";
    return base;
  }
  const low = Math.max(0, row - spec.anchorRadius);
  const high = Math.min(h - 1, row + spec.anchorRadius);
  const forced: ModelPath[] = [];
  let supported = false;
  for (let j = low; j <= high; j++) {
    const weight = model.w[column * h + j];
    const through = model.f[column * h + j] + model.g[column * h + j] - weight;
    if (model.bestEvidence - through > spec.evidenceMargin + SCORE_EPS) {
      continue;
    }
    if (weight < VISIBILITY_WEIGHT_EPS && model.unknown[column] === false) {
      // 走廊内但局部没有笔迹/网格质量：点击位置本身不可见。
      continue;
    }
    supported = true;
    const prefix = reconstructPrefix(model.back, n, h, column, j);
    const suffix = reconstructSuffix(model.g, n, h, column, j, spec.maxStep);
    const path = prefix;
    for (let ix = column + 1; ix < n; ix++) {
      path[ix] = suffix[ix];
    }
    const grade = gradePath(spec, path, model.unknown, xStart);
    forced.push({ signature: grade.signature, score: grade.score, evidence: round6(through), path });
  }
  if (!supported || forced.length === 0) {
    base.reason = "该位置没有被当前证据中的任何可行曲线解释";
    return base;
  }
  const anchorRow = anchor.y - spec.plot.y0;
  const anchorCompatible = model.paths.filter(candidate =>
    Math.abs(candidate.path[column] - anchorRow) <= spec.anchorRadius);
  const bySignature = new Map<string, ModelPath>();
  for (const candidate of [...anchorCompatible, ...forced]) {
    const existing = bySignature.get(candidate.signature);
    if (!existing || candidate.evidence > existing.evidence) {
      bySignature.set(candidate.signature, candidate);
    }
  }
  const compatible = [...bySignature.values()].sort((a, b) => b.evidence - a.evidence);
  const grades = compatible.map(candidate => gradePath(spec, candidate.path, model.unknown, xStart));
  const scoreValues = [...new Set(grades.map(grade => grade.score))].sort((a, b) => a - b);
  const bestGrade = grades[0];
  base.supported = true;
  base.compatibleSignatures = compatible.map(candidate => candidate.signature);
  base.compatibleScores = scoreValues;
  base.grade = bestGrade;
  if (scoreValues.length > 1) {
    base.verdict = "insufficient";
    base.reason = "锚点仍不能把候选收敛到唯一分值，需要选择更有辨识力的可见位置";
    const anchorSignatureCount = base.compatibleSignatures.length;
    base.betterSuggestions = model.result.suggestions.filter(suggestion =>
      suggestion.resolving || suggestion.signatures.length < anchorSignatureCount,
    ).slice(0, MAX_SUGGESTIONS);
  } else {
    base.verdict = "sufficient";
    base.reason = "锚点把当前候选收敛到同一判分结果";
    base.betterSuggestions = [];
  }
  return base;
}

/** 供工作台校验：重算结果必须与已入账的曲线证据一致，防止借页或换规则。 */
export function curveResultDigest(result: CurveResult): string {
  return digest(result);
}
