import { digest, id, integer, list, object, real, reject, unique } from "../contract.js";

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Choice {
  id: string;
  core: Rect;
  border: number;
}

export type QuestionKind = "marks" | "curve";

export type CurveDirection = "up" | "down" | "flat" | "nondecreasing" | "nonincreasing";

export const CURVE_DIRECTION_ALIASES: Record<string, CurveDirection> = {
  up: "up",
  rising: "up",
  rise: "up",
  increase: "up",
  increasing: "up",
  increases: "up",
  upward: "up",
  down: "down",
  falling: "down",
  fall: "down",
  decrease: "down",
  decreasing: "down",
  decreases: "down",
  downward: "down",
  flat: "flat",
  horizontal: "flat",
  constant: "flat",
  steady: "flat",
  nondecreasing: "nondecreasing",
  nonincreasing: "nonincreasing",
};

export interface AxisTick {
  /** 离散坐标的数学坐标值（可为负）。 */
  value: number;
  /** 该网格线在参考画布上的像素列或行。 */
  at: number;
}

export interface CurveReadingItem {
  id: string;
  type: "reading";
  /** 指定读数位置（横轴坐标值）。 */
  at: number;
  /** 该位置纵坐标允许范围（数学坐标值）。 */
  yMin: number;
  yMax: number;
  /** 该判分项目的分值。 */
  points: number;
}

export interface CurveTrendItem {
  id: string;
  type: "trend";
  /** 要求变化方向的横轴区间（坐标值）。 */
  from: number;
  to: number;
  direction: CurveDirection;
  points: number;
}

export type CurveItem = CurveReadingItem | CurveTrendItem;

export interface CurveSpec {
  /** 作图区（参考坐标矩形，半开）。 */
  plot: Rect;
  /** 离散横坐标网格线（像素列 ↔ 坐标值）。 */
  xTicks: AxisTick[];
  /** 离散纵坐标网格线（像素行 ↔ 坐标值，屏幕行向下）。 */
  yTicks: AxisTick[];
  /** 供估计网格背景概率质量的纸面范围。 */
  background: Rect;
  /** 有效答案必须经过的横轴区间（坐标值）。 */
  passX: { from: number; to: number };
  /** 相邻像素列之间允许的最大纵坐标位移（像素行）。 */
  maxStep: number;
  /** 最多可跨过的连续未知（缺测）列数。 */
  maxGap: number;
  /** 轨迹局部核心的半径（像素）。 */
  coreRadius: number;
  /** 人工锚点匹配轨迹时允许的行偏差（像素）。 */
  anchorRadius: number;
  /** 候选累积证据与最佳可行曲线的允许差距（同累积权重单位）。 */
  evidenceMargin: number;
  /** 读数与方向判定的容差（数学坐标单位）。 */
  gradeTolerance: number;
  /** 判分项目，满足项目分值相加为整题得分。 */
  items: CurveItem[];
}

export interface Question {
  id: string;
  /** 涂格题允许标记数；曲线题为 0。 */
  maxMarks: number;
  /** 涂格题选项核心；曲线题为空数组。 */
  choices: Choice[];
  /** 缺省为涂格题，兼容旧版式。 */
  kind?: QuestionKind;
  /** kind === "curve" 时的曲线版式声明。 */
  curve?: CurveSpec;
}

export interface Rule {
  minCoverage: number;
  clearBelow: number;
  markAbove: number;
  singleMargin: number;
}

export interface Layout {
  id: string;
  revision: number;
  width: number;
  height: number;
  maxShift: number;
  rule: Rule;
  questions: Question[];
}

export interface LayoutRef {
  id: string;
  revision: number;
}

export interface Page {
  id: string;
  width: number;
  height: number;
  dx: number;
  dy: number;
  logits: (number | null)[];
}

export const MAX_PIXELS = 262_144;
export const MAX_BATCH_PIXELS = 1_048_576;
export const MAX_SHIFT = 32;
export const MAX_CURVE_STEP = 32;
export const MAX_CURVE_GAP = 64;
export const MAX_CURVE_ITEMS = 24;
export const MAX_CURVE_TICKS = 64;

export function isCurveQuestion(question: Question): question is Question & { curve: CurveSpec } {
  return question.kind === "curve" && question.curve !== undefined;
}

export function area(rect: Rect): number {
  return (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
}

export function expand(core: Rect, border: number): Rect {
  return {
    x0: core.x0 - border,
    y0: core.y0 - border,
    x1: core.x1 + border,
    y1: core.y1 + border,
  };
}

function intersect(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function rectangle(value: unknown, path: string, width: number, height: number): Rect {
  const row = object(value, path, ["x0", "y0", "x1", "y1"]);
  const x0 = integer(row.x0, path + ".x0", 0, width - 1);
  const y0 = integer(row.y0, path + ".y0", 0, height - 1);
  return {
    x0,
    y0,
    x1: integer(row.x1, path + ".x1", x0 + 1, width),
    y1: integer(row.y1, path + ".y1", y0 + 1, height),
  };
}

function rule(value: unknown): Rule {
  const row = object(value, "rule", ["minCoverage", "clearBelow", "markAbove", "singleMargin"]);
  const result = {
    minCoverage: real(row.minCoverage, "rule.minCoverage", 0.05, 1),
    clearBelow: real(row.clearBelow, "rule.clearBelow", 0, 1),
    markAbove: real(row.markAbove, "rule.markAbove", 0, 1),
    singleMargin: real(row.singleMargin, "rule.singleMargin", 0, 1),
  };
  if (result.markAbove - result.clearBelow < 0.000002) {
    reject("清空阈值和标记阈值至少相隔 0.000002");
  }
  return result;
}

function validateWindows(questions: Question[], width: number, height: number): void {
  const choices = questions.flatMap(question => question.choices);
  for (let i = 0; i < choices.length; i++) {
    const outer = expand(choices[i].core, choices[i].border);
    if (outer.x0 < 0 || outer.y0 < 0 || outer.x1 > width || outer.y1 > height) {
      reject("参考版式中每个标记的背景环应完整位于画布内");
    }
    for (let j = 0; j < choices.length; j++) {
      if (i !== j && intersect(outer, choices[j].core)) {
        reject("标记窗口不能把其他选项的核心当成背景");
      }
    }
  }
}

function readTicks(value: unknown, path: string, axis: "x" | "y", limit: number): AxisTick[] {
  const entries = list(value, path, 2, MAX_CURVE_TICKS).map((item, index) => {
    const field = `${path}[${index}]`;
    const row = object(item, field, ["value", "at", "coord", "pixel", "position"]);
    const tickValue = real(
      row.value ?? row.coord,
      `${field}.value`,
      -1000,
      1000,
    );
    const at = integer(row.at ?? row.pixel ?? row.position, `${field}.at`, 0, limit - 1);
    return { value: tickValue === 0 ? 0 : tickValue, at };
  });
  const values = new Set<number>();
  const positions = new Set<number>();
  for (const tick of entries) {
    if (values.has(tick.value)) {
      reject(`${path} 的离散坐标值重复 ${tick.value}`);
    }
    if (positions.has(tick.at)) {
      reject(`${path} 的网格像素位置重复 ${tick.at}`);
    }
    values.add(tick.value);
    positions.add(tick.at);
  }
  if (axis === "x" && entries.some((tick, i) => i > 0 && tick.at < entries[i - 1].at && tick.value > entries[i - 1].value)) {
    // 横坐标轴像素位置与坐标值应同向单调；反向排列（如直接给出降序）仍可插值，这里不拒绝。
  }
  return entries;
}

function readCurveItem(value: unknown, path: string, xDomain: [number, number], pass: { from: number; to: number }): CurveItem {
  const row = object(value, path, [
    "id", "type", "kind", "points", "score", "weight",
    "at", "position", "x", "yMin", "ymin", "low", "yMax", "ymax", "high",
    "from", "start", "to", "end", "direction", "dir", "trend",
  ]);
  const itemId = id(row.id, `${path}.id`);
  const rawType = typeof row.type === "string" ? row.type : (typeof row.kind === "string" ? row.kind : undefined);
  const type = rawType === "reading" || rawType === "read" || rawType === "position" || rawType === "point"
    ? "reading"
    : rawType === "trend" || rawType === "direction" || rawType === "change"
      ? "trend"
      : reject(`${path}.type 应为 reading 或 trend`);
  const points = integer(row.points ?? row.score ?? row.weight, `${path}.points`, 1, 1000);
  const withinPass = (v: number, label: string): number => {
    if (v < Math.min(pass.from, pass.to) - 1e-9 || v > Math.max(pass.from, pass.to) + 1e-9) {
      reject(`${path}.${label} 应落在有效横轴区间 ${pass.from}..${pass.to} 内`);
    }
    return v;
  };
  if (type === "reading") {
    const at = real(row.at ?? row.position ?? row.x, `${path}.at`, xDomain[0], xDomain[1]);
    withinPass(at, "at");
    const yMin = real(row.yMin ?? row.ymin ?? row.low, `${path}.yMin`, -1000, 1000);
    const yMax = real(row.yMax ?? row.ymax ?? row.high, `${path}.yMax`, -1000, 1000);
    if (yMin >= yMax) {
      reject(`${path} 的纵坐标范围要求 yMin < yMax`);
    }
    return { id: itemId, type, at, yMin, yMax, points };
  }
  const from = real(row.from ?? row.start, `${path}.from`, xDomain[0], xDomain[1]);
  const to = real(row.to ?? row.end, `${path}.to`, xDomain[0], xDomain[1]);
  withinPass(from, "from");
  withinPass(to, "to");
  if (from >= to) {
    reject(`${path} 的趋势区间要求 from < to`);
  }
  const rawDirection = row.direction ?? row.dir ?? row.trend;
  if (typeof rawDirection !== "string" || !CURVE_DIRECTION_ALIASES[rawDirection]) {
    reject(`${path}.direction 应为 up、down、flat、nondecreasing 或 nonincreasing`);
  }
  return { id: itemId, type, from, to, direction: CURVE_DIRECTION_ALIASES[rawDirection], points };
}

export function readCurveSpec(value: unknown, path: string, width: number, height: number): CurveSpec {
  const row = object(value, path, [
    "plot", "area", "drawing", "xTicks", "xticks", "xAxis", "xGrid",
    "yTicks", "yticks", "yAxis", "yGrid", "background", "bg", "paper", "backgroundRange",
    "passX", "pass", "interval", "xRange", "requiredRange",
    "maxStep", "maxMove", "maxDy", "step", "maxDisplacement",
    "maxGap", "maxUnknown", "maxMissing", "gap", "maxOcclusion",
    "coreRadius", "radius", "core", "anchorRadius", "anchorTolerance",
    "evidenceMargin", "margin", "candidateMargin", "evidenceTolerance",
    "gradeTolerance", "tolerance", "yTolerance", "tol",
    "items", "criteria", "checks",
  ]);
  const plot = rectangle(row.plot ?? row.area ?? row.drawing, `${path}.plot`, width, height);
  const xTicks = readTicks(row.xTicks ?? row.xticks ?? row.xAxis ?? row.xGrid, `${path}.xTicks`, "x", width);
  const yTicks = readTicks(row.yTicks ?? row.yticks ?? row.yAxis ?? row.yGrid, `${path}.yTicks`, "y", height);
  const background = rectangle(
    row.background ?? row.bg ?? row.paper ?? row.backgroundRange,
    `${path}.background`,
    width,
    height,
  );
  const passRow = object(row.passX ?? row.pass ?? row.interval ?? row.xRange ?? row.requiredRange, `${path}.passX`, [
    "from", "to", "start", "end", "min", "max",
  ]);
  const passFrom = real(passRow.from ?? passRow.start ?? passRow.min, `${path}.passX.from`, -1000, 1000);
  const passTo = real(passRow.to ?? passRow.end ?? passRow.max, `${path}.passX.to`, -1000, 1000);
  if (passFrom >= passTo) {
    reject(`${path}.passX 要求 from < to`);
  }
  const xValues = xTicks.map(tick => tick.value);
  const xDomain: [number, number] = [Math.min(...xValues), Math.max(...xValues)];
  if (passFrom < xDomain[0] || passTo > xDomain[1]) {
    reject(`${path}.passX 应落在离散横坐标声明的坐标范围内`);
  }
  const mapX = (v: number): number => interpolateTick(xTicks, v, "value", "at");
  const xStart = Math.round(mapX(passFrom));
  const xEnd = Math.round(mapX(passTo));
  if (xStart < plot.x0 || xEnd > plot.x1 || xEnd <= xStart) {
    reject(`${path}.passX 映射到像素列 ${xStart}..${xEnd} 后应完整位于作图区 ${plot.x0}..${plot.x1} 内`);
  }
  const maxStep = integer(
    row.maxStep ?? row.maxMove ?? row.maxDy ?? row.step ?? row.maxDisplacement,
    `${path}.maxStep`,
    0,
    MAX_CURVE_STEP,
  );
  const maxGap = integer(
    row.maxGap ?? row.maxUnknown ?? row.maxMissing ?? row.gap ?? row.maxOcclusion,
    `${path}.maxGap`,
    0,
    MAX_CURVE_GAP,
  );
  const coreRadius = integer(row.coreRadius ?? row.radius ?? row.core ?? 1, `${path}.coreRadius`, 0, 8);
  const anchorRadius = integer(row.anchorRadius ?? row.anchorTolerance ?? 2, `${path}.anchorRadius`, 0, 16);
  const evidenceMargin = real(
    row.evidenceMargin ?? row.margin ?? row.candidateMargin ?? row.evidenceTolerance,
    `${path}.evidenceMargin`,
    0,
    100,
  );
  const gradeTolerance = real(row.gradeTolerance ?? row.tolerance ?? row.yTolerance ?? row.tol ?? 0.25, `${path}.gradeTolerance`, 0, 10);
  const items = list(row.items ?? row.criteria ?? row.checks, `${path}.items`, 1, MAX_CURVE_ITEMS)
    .map((item, index) => readCurveItem(item, `${path}.items[${index}]`, xDomain, { from: passFrom, to: passTo }));
  unique(items, item => item.id, `${path}.items`);
  const yValues = yTicks.map(tick => tick.value);
  const yDomain: [number, number] = [Math.min(...yValues), Math.max(...yValues)];
  for (const item of items) {
    if (item.type === "reading" && (item.yMin < yDomain[0] || item.yMax > yDomain[1])) {
      reject(`${path}.items 中读数 ${item.id} 的纵坐标范围超出离散纵坐标声明`);
    }
  }
  return {
    plot,
    xTicks,
    yTicks,
    background,
    passX: { from: passFrom === 0 ? 0 : passFrom, to: passTo === 0 ? 0 : passTo },
    maxStep,
    maxGap,
    coreRadius,
    anchorRadius,
    evidenceMargin,
    gradeTolerance,
    items,
  };
}

/** 分段线性插值：points 按 a 排序后，由 q 求 b；刻度可为反向单调。 */
export function interpolateTick(points: AxisTick[], query: number, fromKey: "value" | "at", toKey: "value" | "at"): number {
  const ordered = [...points].sort((a, b) => a[fromKey] - b[fromKey]);
  if (query <= ordered[0][fromKey]) {
    const [first, second] = ordered;
    if (ordered.length === 1 || second[fromKey] === first[fromKey]) {
      return first[toKey];
    }
    const ratio = (query - first[fromKey]) / (second[fromKey] - first[fromKey]);
    return first[toKey] + ratio * (second[toKey] - first[toKey]);
  }
  for (let i = 1; i < ordered.length; i++) {
    const left = ordered[i - 1];
    const right = ordered[i];
    if (query <= right[fromKey]) {
      const span = right[fromKey] - left[fromKey];
      const ratio = span === 0 ? 0 : (query - left[fromKey]) / span;
      return left[toKey] + ratio * (right[toKey] - left[toKey]);
    }
  }
  const last = ordered.at(-1)!;
  const previous = ordered.at(-2) ?? last;
  const span = last[fromKey] - previous[fromKey];
  const ratio = span === 0 ? 0 : (query - last[fromKey]) / span;
  return last[toKey] + ratio * (last[toKey] - previous[toKey]);
}

export function readLayout(value: unknown): Layout {
  const row = object(value, "layout", [
    "id", "revision", "width", "height", "maxShift", "rule", "questions",
  ]);
  const width = integer(row.width, "layout.width", 3, 1024);
  const height = integer(row.height, "layout.height", 3, 1024);
  if (width * height > MAX_PIXELS) {
    reject("参考画布像素数超过上限");
  }
  const questions = list(row.questions, "layout.questions", 1, 64).map((item, index) => {
    const path = `questions[${index}]`;
    const entry = object(item, path, [
      "id", "maxMarks", "choices", "kind", "type", "curve", "curveSpec",
    ]);
    const declaredKind = typeof entry.kind === "string" ? entry.kind
      : typeof entry.type === "string" ? entry.type : undefined;
    if (declaredKind === "curve" || declaredKind === "curve-question"
        || (declaredKind === undefined && (entry.curve !== undefined || entry.curveSpec !== undefined))) {
      const spec = readCurveSpec(entry.curve ?? entry.curveSpec, path + ".curve", width, height);
      return {
        id: id(entry.id, path + ".id"),
        maxMarks: 0,
        choices: [] as Choice[],
        kind: "curve" as const,
        curve: spec,
      };
    }
    if (declaredKind !== undefined && declaredKind !== "marks" && declaredKind !== "mark" && declaredKind !== "choice") {
      reject(`${path}.kind 应为 marks 或 curve`);
    }
    const choices = list(entry.choices, path + ".choices", 2, 16).map((item, position) => {
      const field = `${path}.choices[${position}]`;
      const choice = object(item, field, ["id", "core", "border"]);
      return {
        id: id(choice.id, field + ".id"),
        core: rectangle(choice.core, field + ".core", width, height),
        border: integer(choice.border, field + ".border", 1, 16),
      };
    });
    unique(choices, choice => choice.id, path + ".choices");
    return {
      id: id(entry.id, path + ".id"),
      maxMarks: integer(entry.maxMarks, path + ".maxMarks", 1, choices.length),
      choices,
      kind: "marks" as const,
    };
  });
  unique(questions, question => question.id, "layout.questions");
  validateWindows(questions, width, height);
  return {
    id: id(row.id, "layout.id"),
    revision: integer(row.revision, "layout.revision", 1, 2_147_483_647),
    width,
    height,
    maxShift: integer(row.maxShift, "layout.maxShift", 0, MAX_SHIFT),
    rule: rule(row.rule),
    questions,
  };
}

export function readRef(value: unknown): LayoutRef {
  const row = object(value, "layoutRef", ["id", "revision"]);
  return {
    id: id(row.id, "layoutRef.id"),
    revision: integer(row.revision, "layoutRef.revision", 1, 2_147_483_647),
  };
}

export function layoutKey(ref: LayoutRef): string {
  return `${ref.id}:${ref.revision}`;
}

export function readPage(value: unknown, path: string): Page {
  const row = object(value, path, ["id", "width", "height", "dx", "dy", "logits"]);
  const width = integer(row.width, path + ".width", 1, 1024);
  const height = integer(row.height, path + ".height", 1, 1024);
  const size = width * height;
  if (size > MAX_PIXELS) {
    reject(`${path} 像素数超过上限`);
  }
  const logits = list(row.logits, path + ".logits", size, size).map((sample, index) => (
    sample === null ? null : Math.fround(real(sample, `${path}.logits[${index}]`, -32, 32))
  ));
  return {
    id: id(row.id, path + ".id"),
    width,
    height,
    dx: integer(row.dx, path + ".dx", -MAX_SHIFT, MAX_SHIFT),
    dy: integer(row.dy, path + ".dy", -MAX_SHIFT, MAX_SHIFT),
    logits,
  };
}

export function checkAlignment(layout: Layout, page: Page): void {
  if (Math.abs(page.dx) > layout.maxShift || Math.abs(page.dy) > layout.maxShift) {
    reject(`页面 ${page.id} 偏移量超出版式允许范围`);
  }
}

export function pageEvidenceKey(page: Page): string {
  // 同一份张量改名后仍是同一份准入证据。
  return digest({
    width: page.width,
    height: page.height,
    dx: page.dx,
    dy: page.dy,
    logits: page.logits,
  });
}
