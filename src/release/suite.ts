import { choose, digest, id, list, object, reject, unique } from "../contract.js";
import { checkAlignment, pageEvidenceKey, readPage, readRef, isCurveQuestion } from "../operator/layout.js";
import type { Layout, LayoutRef, Page } from "../operator/layout.js";
import type { DecisionKind, ReviewReason } from "../operator/decision.js";

export const LABELS = ["blank", "marked", "review"] as const;
export const GROUPS = ["clean", "offset", "masked"] as const;
export type Group = typeof GROUPS[number];

/** 曲线题真值：期望分值、满足项目、判读状态与复核原因，可选人工锚点样页。 */
export interface CurveLabel {
  /** 期望整题得分；复核原因类样页可只声明状态与原因。 */
  score?: number;
  satisfied?: string[];
  status?: DecisionKind;
  reasons?: ReviewReason[];
  anchor?: { x: number; y: number; verdict?: "sufficient" | "insufficient" | "unsupported" };
}

export interface Label {
  question: string;
  kind: DecisionKind;
  marks: string[];
  curve?: CurveLabel;
}

export interface Sample {
  group: Group;
  page: Page;
  labels: Label[];
}

export interface Suite {
  id: string;
  layout: LayoutRef;
  samples: Sample[];
}

export interface SuiteSummary {
  id: string;
  layout: LayoutRef;
  fingerprint: string;
  pages: number;
  counts: Record<Group, number>;
  labels: Record<DecisionKind, number>;
}

const MAX_SUITE_PIXELS = 524_288;

function readCurveLabel(value: unknown, path: string): CurveLabel {
  const row = object(value, path, ["score", "points", "satisfied", "items", "status", "kind", "reasons", "anchor"]);
  const rawScore = row.score ?? row.points;
  const label: CurveLabel = {};
  if (rawScore !== undefined) {
    label.score = integerLike(rawScore, `${path}.score`, 0, 100_000);
  }
  const rawSatisfied = row.satisfied ?? row.items;
  if (rawSatisfied !== undefined) {
    label.satisfied = list(rawSatisfied, `${path}.satisfied`, 0, 64)
      .map((item, index) => id(item, `${path}.satisfied[${index}]`));
    unique(label.satisfied, item => item, `${path}.satisfied`);
  }
  if (row.status !== undefined || row.kind !== undefined) {
    label.status = choose(row.status ?? row.kind, `${path}.status`, LABELS);
  }
  if (row.reasons !== undefined) {
    label.reasons = list(row.reasons, `${path}.reasons`, 1, 16).map((item, index) =>
      choose(item, `${path}.reasons[${index}]`, [
        "coverage", "uncertain", "close_single", "too_many_marks",
        "curve_ambiguous", "curve_occlusion", "curve_evidence", "curve_resource",
      ] as const));
  }
  if (row.anchor !== undefined) {
    const anchorRow = object(row.anchor, `${path}.anchor`, ["x", "y", "verdict"]);
    const x = integerLike(anchorRow.x, `${path}.anchor.x`, 0, 4095);
    const y = integerLike(anchorRow.y, `${path}.anchor.y`, 0, 4095);
    const verdict = anchorRow.verdict === undefined
      ? undefined
      : choose(anchorRow.verdict, `${path}.anchor.verdict`, ["sufficient", "insufficient", "unsupported"] as const);
    label.anchor = verdict ? { x, y, verdict } : { x, y };
  }
  return label;
}

function integerLike(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    reject(`${path} 应为 ${min} 至 ${max} 之间的整数`);
  }
  return value;
}

function readLabel(value: unknown, path: string): Label {
  const row = object(value, path, ["question", "kind", "marks", "curve"]);
  const kind = choose(row.kind, path + ".kind", LABELS);
  // 曲线题真值用 curve 描述分值与判分，marks 恒为空；涂格题 marked 必须有选项。
  const curveLabel = row.curve !== undefined ? readCurveLabel(row.curve, `${path}.curve`) : undefined;
  const marks = list(
    row.marks ?? [],
    path + ".marks",
    kind === "marked" && !curveLabel ? 1 : 0,
    kind === "marked" ? 16 : 0,
  )
    .map((item, index) => id(item, `${path}.marks[${index}]`));
  unique(marks, item => item, path + ".marks");
  const label: Label = { question: id(row.question, path + ".question"), kind, marks: marks.sort() };
  if (curveLabel) {
    label.curve = curveLabel;
  }
  return label;
}

export function readSuite(value: unknown): Suite {
  const row = object(value, "suite", ["id", "layout", "samples"]);
  let pixels = 0;
  const samples = list(row.samples, "suite.samples", 1, 32).map((item, index) => {
    const path = `samples[${index}]`;
    const sample = object(item, path, ["group", "page", "labels"]);
    const page = readPage(sample.page, path + ".page");
    pixels += page.logits.length;
    if (pixels > MAX_SUITE_PIXELS) {
      reject("校验集张量总量超过上限");
    }
    const labels = list(sample.labels, path + ".labels", 1, 64)
      .map((item, position) => readLabel(item, `${path}.labels[${position}]`));
    unique(labels, label => label.question, path + ".labels");
    labels.sort((a, b) => a.question < b.question ? -1 : a.question > b.question ? 1 : 0);
    return { group: choose(sample.group, path + ".group", GROUPS), page, labels };
  });
  unique(samples, sample => sample.page.id, "suite.samples");
  unique(samples, sample => pageEvidenceKey(sample.page), "suite.samples 的校验证据");
  return {
    id: id(row.id, "suite.id"),
    layout: readRef(row.layout),
    samples,
  };
}

export function characterize(suite: Suite, layout: Layout): SuiteSummary {
  const counts: Record<Group, number> = { clean: 0, offset: 0, masked: 0 };
  const labels: Record<DecisionKind, number> = { blank: 0, marked: 0, review: 0 };
  for (const sample of suite.samples) {
    const { page } = sample;
    checkAlignment(layout, page);
    const hasMask = page.logits.includes(null);
    const shifted = page.dx !== 0 || page.dy !== 0;
    const dimsMatch = page.width === layout.width && page.height === layout.height;
    if ((sample.group === "clean" && (hasMask || shifted || !dimsMatch))
        || (sample.group === "offset" && (!shifted || hasMask))
        || (sample.group === "masked" && !hasMask)) {
      reject(`校验页面 ${page.id} 与分组 ${sample.group} 的声明不符`);
    }
    if (sample.labels.length !== layout.questions.length) {
      reject(`校验页面 ${page.id} 需要给版式的每道题标注真值`);
    }
    const byQuestion = new Map(sample.labels.map(label => [label.question, label]));
    for (const question of layout.questions) {
      const label = byQuestion.get(question.id);
      if (!label) {
        reject(`校验页面 ${page.id} 缺少题目 ${question.id} 的真值`);
      }
      if (isCurveQuestion(question)) {
        if (!label.curve) {
          reject(`校验页面 ${page.id} 的曲线题 ${question.id} 缺少 curve 真值`);
        }
        const total = question.curve.items.reduce((sum, item) => sum + item.points, 0);
        if (label.curve.score !== undefined && label.curve.score > total) {
          reject(`校验页面 ${page.id} 的曲线题 ${question.id} 真值分值超过版式总分 ${total}`);
        }
        if (label.curve.satisfied) {
          const itemIds = new Set(question.curve.items.map(item => item.id));
          if (label.curve.satisfied.some(item => !itemIds.has(item))) {
            reject(`校验页面 ${page.id} 的曲线题 ${question.id} 真值引用了不存在的判分项目`);
          }
        }
      } else {
        const validChoices = new Set(question.choices.map(choice => choice.id));
        if (label.marks.length > question.maxMarks || label.marks.some(mark => !validChoices.has(mark))) {
          reject(`校验页面 ${page.id} 的题目 ${question.id} 真值不符合版式`);
        }
      }
      labels[label.kind]++;
    }
    counts[sample.group]++;
  }
  return {
    id: suite.id,
    layout: suite.layout,
    pages: suite.samples.length,
    fingerprint: digest(suite),
    counts,
    labels,
  };
}
