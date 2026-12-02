import { choose, conflict, digest, id, list, missing, object, reject } from "../contract.js";
import type { Page } from "../operator/layout.js";
import { readPage } from "../operator/layout.js";
import { isCurveQuestion } from "../operator/layout.js";
import type { CurveAnchorReport, CurvePoint, CurveResult } from "../operator/curve.js";
import type { Run } from "./batch.js";
import type { QuestionResult, ReviewReason } from "../operator/decision.js";
import type { Layout } from "../operator/layout.js";

type DecisionKindLike = "blank" | "marked" | "review";

export interface CurveAnchorInput extends CurvePoint {}

export interface CurveResolution {
  verdict: CurveAnchorReport["verdict"];
  signature: string | null;
  score: number | null;
  total: number;
  satisfiedItems: string[];
  compatibleSignatures: string[];
  anchor: CurveAnchorInput;
}

export interface ReviewInput {
  run: string;
  page: string;
  question: string;
  reviewer: string;
  /** 涂格确认为 blank/marked；曲线锚点充分时同样落为 blank/marked，锚点不足时保留 review。 */
  kind: DecisionKindLike;
  marks: string[];
  evidence: string;
  /** 曲线题人工选择的可见轨迹位置（参考像素坐标）。 */
  anchor?: CurveAnchorInput;
  /** 登记时由当前张量复算得到的锚点结论快照。 */
  curve?: CurveResolution;
  /** 仅提交期携带的原始页张量，用于锚点复算；不写入账本。 */
  tensor?: Page;
}

export interface AnchorCheckRequest {
  run: string;
  page: string;
  question: string;
  evidence: string;
  anchor: CurveAnchorInput;
  tensor: Page;
}

interface QueueItem {
  page: string;
  question: string;
  reasons: ReviewReason[];
  evidence: string;
  resolution: ReviewInput | null;
  curve: CurveResult | null;
}

export interface Queue {
  run: string;
  unresolved: number;
  outcomes: Record<DecisionKindLike, number>;
  total: number;
  nextOffset: number | null;
  items: QueueItem[];
}

function readEvidence(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    reject(`${path} 应为待复核题目的摘要`);
  }
  return value;
}

function readAnchor(value: unknown, path: string): CurveAnchorInput {
  const row = object(value, path, ["x", "y", "column", "row", "px", "py"]);
  const x = row.x ?? row.column ?? row.px;
  const y = row.y ?? row.row ?? row.py;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 0 || x > 4095
      || typeof y !== "number" || !Number.isInteger(y) || y < 0 || y > 4095) {
    reject(`${path} 应为画布内的整数像素位置 {x,y}`);
  }
  return { x, y };
}

export function readReview(value: unknown): ReviewInput {
  const row = object(value, "review", [
    "run", "page", "question", "reviewer", "kind", "marks", "evidence",
    "anchor", "curve", "tensor",
  ]);
  const base = {
    run: id(row.run, "run"),
    page: id(row.page, "page"),
    question: id(row.question, "question"),
    reviewer: id(row.reviewer, "reviewer"),
    evidence: readEvidence(row.evidence, "evidence"),
  };
  if (row.anchor !== undefined) {
    const anchor = readAnchor(row.anchor, "anchor");
    const result: ReviewInput = { ...base, kind: "review", marks: [], anchor };
    if (row.tensor !== undefined) {
      result.tensor = readPage(row.tensor, "review.tensor");
    }
    return result;
  }
  const kind = choose(row.kind, "kind", ["blank", "marked"]);
  const marks = list(row.marks, "marks", kind === "blank" ? 0 : 1, kind === "blank" ? 0 : 16)
    .map((mark, index) => id(mark, `marks[${index}]`));
  const uniqueMarks = new Set(marks);
  if (uniqueMarks.size !== marks.length) {
    reject("marks 重复标识");
  }
  return { ...base, kind, marks: marks.sort() };
}

export function readAnchorCheck(value: unknown): AnchorCheckRequest {
  const row = object(value, "anchor-check", ["run", "page", "question", "evidence", "anchor", "tensor"]);
  return {
    run: id(row.run, "run"),
    page: id(row.page, "page"),
    question: id(row.question, "question"),
    evidence: readEvidence(row.evidence, "evidence"),
    anchor: readAnchor(row.anchor, "anchor"),
    tensor: readPage(row.tensor, "anchor-check.tensor"),
  };
}

export function reviewKey(review: Pick<ReviewInput, "page" | "question">): string {
  return `${review.page}:${review.question}`;
}

export function reviewEvidence(run: Run, page: string, question: QuestionResult): string {
  return digest({
    run: run.id,
    page,
    generation: run.generation,
    layoutDigest: run.layoutDigest,
    question,
  });
}

function checkCurveReview(layout: Layout, decision: QuestionResult, input: ReviewInput): void {
  const curve = decision.curve;
  const spec = layout.questions.find(question => question.id === decision.id);
  if (!curve || !spec || !isCurveQuestion(spec)) {
    conflict("该题不是曲线题，不能登记曲线锚点");
  }
  if (!input.anchor) {
    reject("曲线题人工确认必须给出可见轨迹锚点 anchor");
  }
  const { x, y } = input.anchor;
  if (x < curve.xStart || x >= curve.xEnd || y < spec.curve.plot.y0 || y >= spec.curve.plot.y1) {
    conflict("锚点不在该题当前曲线证据的作图区间内，不能借用其他页面或规则的锚");
  }
  const resolution = input.curve;
  if (!resolution || resolution.anchor.x !== x || resolution.anchor.y !== y) {
    conflict("曲线锚点结论与登记位置不一致");
  }
  if (resolution.verdict === "unsupported") {
    conflict("证据无法支持该标注位置");
  }
  const knownSignatures = new Set([curve.best.signature, ...curve.candidates.map(candidate => candidate.signature)]);
  if (resolution.verdict === "sufficient") {
    if (input.kind !== "marked" && input.kind !== "blank") {
      conflict("锚点充分时必须给出确定判读");
    }
    if (!resolution.signature || !knownSignatures.has(resolution.signature)) {
      conflict("锚点收敛的读法不在当前证据候选中");
    }
    const matched = curve.candidates.find(candidate => candidate.signature === resolution.signature)
      ?? (curve.best.signature === resolution.signature ? curve.best : undefined);
    if (matched && resolution.score !== matched.score) {
      conflict("锚点结论分值与当前候选证据不一致");
    }
  } else if (resolution.verdict === "insufficient") {
    if (input.kind !== "review") {
      conflict("锚点不足时题目仍应保持待核");
    }
  } else {
    conflict("未知的锚点结论");
  }
}

export function checkReview(run: Run, layout: Layout, input: ReviewInput): void {
  if (run.mode !== "live") {
    conflict("预览批次不进入人工确认");
  }
  const decision = run.pages.find(page => page.id === input.page)
    ?.questions.find(question => question.id === input.question);
  if (!decision) {
    missing("该批次下没有对应的页面与题目");
  }
  if (decision.kind !== "review" || reviewEvidence(run, input.page, decision) !== input.evidence) {
    conflict("该题无需复核或查看的证据与原结果不一致");
  }
  if (input.anchor !== undefined) {
    checkCurveReview(layout, decision, input);
    return;
  }
  const question = layout.questions.find(item => item.id === decision.id)!;
  if (isCurveQuestion(question)) {
    conflict("曲线题请使用轨迹锚点登记人工标注");
  }
  const allowed = new Set(question.choices.map(choice => choice.id));
  if (input.marks.length > question.maxMarks || input.marks.some(mark => !allowed.has(mark))) {
    reject("人工确认的选项必须属于原批次版式，并满足可选数量");
  }
}

export function reviewQueue(
  run: Run,
  resolutions: ReadonlyMap<string, ReviewInput>,
  offset: number,
  limit: number,
  pendingOnly: boolean,
): Queue {
  if (run.mode !== "live") {
    conflict("预览批次没有人工复核队列");
  }
  const outcomes = { ...run.outcomes } as Record<DecisionKindLike, number>;
  const items: QueueItem[] = [];
  let position = 0;
  for (const page of run.pages) {
    for (const question of page.questions) {
      if (question.kind !== "review") {
        continue;
      }
      const resolution = resolutions.get(reviewKey({ page: page.id, question: question.id })) ?? null;
      // 只有最终判读（涂格确认或充分锚点）才改变合并计数；
      // 锚点不足的标注只是复核过程记录，题目仍在待核队列。
      const resolved = resolution !== null && resolution.kind !== "review";
      if (resolution && resolved) {
        outcomes.review--;
        outcomes[resolution.kind]++;
        if (pendingOnly) {
          continue;
        }
      }
      if (position >= offset && items.length < limit) {
        items.push({
          page: page.id,
          question: question.id,
          reasons: question.reasons,
          evidence: reviewEvidence(run, page.id, question),
          resolution,
          curve: question.curve ?? null,
        });
      }
      position++;
    }
  }
  return {
    run: run.id,
    total: position,
    unresolved: outcomes.review,
    outcomes,
    nextOffset: offset + items.length < position ? offset + items.length : null,
    items,
  };
}
