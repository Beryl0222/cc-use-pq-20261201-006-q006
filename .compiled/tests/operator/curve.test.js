import assert from "node:assert/strict";
import test from "node:test";
import { analyzeCurve, evaluateCurveAnchor } from "../../src/operator/curve.js";
import { planPages, runPage, DEFAULT_BUDGET } from "../../src/operator/execute.js";
import { readLayout } from "../../src/operator/layout.js";
import { AMB_ANCHOR_EMPTY, AMB_ANCHOR_LOWER, AMB_ANCHOR_SHARED, AMB_ANCHOR_UPPER, AMB_LOWER_ROW, AMB_UPPER_ROW, ambLayout, ambPage, ambSuite, CANONICAL_CURVE, coordinatePage, mainLayout, mainSuite, } from "../curve-scenarios.js";
function curveQuestion(layout, id) {
    const question = layout.questions.find(item => item.id === id);
    assert.ok(question && question.kind === "curve" && question.curve);
    return question.curve;
}
function runCurve(layout, page, kernel = "sparse", scratch = DEFAULT_BUDGET.scratchBytes) {
    const [plan] = planPages(layout, [page], kernel, { ...DEFAULT_BUDGET, scratchBytes: scratch });
    const result = runPage(layout, plan);
    const question = result.questions.find(item => item.curve) ?? result.questions[0];
    assert.ok(question.curve);
    return { pageResult: result, curve: question.curve, kind: question.kind, reasons: question.reasons };
}
test("曲线版式契约：作图区、刻度、背景范围、通过区间、位移、遮挡与分值项目均被校验", () => {
    const layout = mainLayout();
    const spec = curveQuestion(layout, "cq");
    assert.equal(spec.xTicks.length, 13);
    assert.equal(spec.yTicks.length, 7);
    assert.equal(spec.maxStep, 2);
    assert.equal(spec.maxGap, 3);
    assert.equal(spec.items.reduce((sum, item) => sum + item.points, 0), 14);
    assert.throws(() => readLayout({ ...layout, questions: [layout.questions[0], { ...layout.questions[1], curve: { ...spec, direction: "sideways" } }] }), /direction|direction 应为/);
    const badPass = JSON.parse(JSON.stringify(layout));
    badPass.questions[1].curve.passX = { from: 9, to: 1 };
    assert.throws(() => readLayout(badPass), /from < to/);
    const outsidePlot = JSON.parse(JSON.stringify(layout));
    outsidePlot.questions[1].curve.passX = { from: 0, to: 12 };
    assert.throws(() => readLayout(outsidePlot), /作图区/);
    const badGap = JSON.parse(JSON.stringify(layout));
    badGap.questions[1].curve.maxGap = -1;
    assert.throws(() => readLayout(badGap), /maxGap/);
    // 旧版纯涂格版式仍然可登记（无 kind 字段）。
    const legacy = readLayout({
        id: "legacy", revision: 1, width: 16, height: 12, maxShift: 3,
        rule: { minCoverage: 0.75, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
        questions: [{ id: "q1", maxMarks: 1, choices: [
                    { id: "A", core: { x0: 2, y0: 2, x1: 4, y1: 4 }, border: 1 },
                    { id: "B", core: { x0: 10, y0: 2, x1: 12, y1: 4 }, border: 1 },
                ] }],
    });
    assert.equal(legacy.questions[0].kind, "marks");
    assert.equal(legacy.questions[0].curve, undefined);
});
test("同一张合成坐标纸：网格线干扰下全局连续曲线恢复真实轨迹并判满分", () => {
    const layout = mainLayout();
    const page = coordinatePage("grid", layout, { curvePixels: CANONICAL_CURVE, brush: 1, markA: true });
    const { curve, kind } = runCurve(layout, page);
    assert.equal(curve.status, "graded");
    assert.equal(kind, "marked");
    assert.equal(curve.grade.score, 14);
    assert.deepEqual(curve.grade.items.map(item => [item.id, item.satisfied]), [
        ["read-x2", true],
        ["read-x7", true],
        ["trend-up", true],
    ]);
    // 恢复的逐列轨迹在关键顶点附近，且没有把同一条曲线接到别的网格线。
    const at = (x) => curve.columnEvidence.find(column => column.x === x);
    assert.ok(Math.abs(at(14).chosenY - 23) <= 1, `x=14 应在 y=23 网格段，实际 ${at(14).chosenY}`);
    assert.ok(Math.abs(at(34).chosenY - 13) <= 1, `x=34 应在 y=13 网格段，实际 ${at(34).chosenY}`);
    for (const x of [19, 20, 21]) {
        const y = at(x).chosenY;
        assert.ok(y >= 17 && y <= 22, `斜升段 x=${x} 应连续位于 17..22，实际 ${y}`);
    }
    assert.ok(at(28).chosenY <= 15, "斜升结束后应接近 y=13 段，不得停在 y=23 网格线");
    // 最佳候选只保存一条完整轨迹，其他候选只有稀疏代表点。
    assert.ok(curve.best.trace && curve.best.trace.length === curve.columns);
    for (const candidate of curve.candidates) {
        assert.equal(candidate.trace, undefined);
        assert.ok(candidate.representative.length >= 2);
    }
    // 三种算子路径的曲线证据完全一致（曲线归约独立于涂格核选择）。
    for (const kernel of ["integral", "striped", "auto"]) {
        const other = runCurve(layout, page, kernel);
        assert.deepEqual(other.curve, curve);
    }
});
test("遮挡：连续未知列不超过 maxGap 时按同一曲线跨过，越限则保留待核原因", () => {
    const layout = mainLayout();
    const allowed = coordinatePage("occluded", layout, {
        curvePixels: CANONICAL_CURVE, brush: 1, markA: true,
        mask: { x0: 24, y0: 3, x1: 27, y1: 35 },
    });
    const ok = runCurve(layout, allowed);
    assert.deepEqual(ok.curve.unknownRuns, [{ x0: 24, x1: 26, length: 3 }]);
    assert.equal(ok.curve.gapViolation, null);
    assert.equal(ok.curve.status, "graded");
    assert.equal(ok.curve.grade.score, 14);
    assert.equal(ok.kind, "marked");
    const tooLong = coordinatePage("overgap", layout, {
        curvePixels: CANONICAL_CURVE, brush: 1, markA: true,
        mask: { x0: 20, y0: 3, x1: 26, y1: 35 },
    });
    const bad = runCurve(layout, tooLong);
    assert.ok(bad.curve.gapViolation);
    assert.equal(bad.curve.gapViolation.length, 6);
    assert.ok(bad.reasons.includes("curve_occlusion"));
    assert.equal(bad.kind, "review");
});
test("有效数据上的低响应与未知遮挡分别记录，观测完整但无笔迹的列不会被跳过", () => {
    const layout = ambLayout();
    const spec = curveQuestion(layout, "acq");
    const page = ambPage("low-response", layout);
    // 把上轨一个观测列的笔迹改成有限但很低的响应（不是 null）。
    const lowIndex = 6 * page.width + 10;
    page.logits[lowIndex] = -2;
    const curve = analyzeCurve(spec, page);
    const column = curve.columnEvidence.find(item => item.x === 10);
    // 有限低响应仍是有效观测列（未知标记为 false），不会被当作遮挡缺口。
    assert.equal(column.unknown, false);
    assert.ok(Number.isFinite(column.maxWeight));
    // 对照：整列 null 才记为未知列。
    const masked = ambPage("unknown-column", layout);
    for (let y = spec.plot.y0; y < spec.plot.y1; y++) {
        masked.logits[y * masked.width + 10 + masked.dx] = null;
    }
    const maskedCurve = analyzeCurve(spec, masked);
    assert.ok(maskedCurve.unknownRuns.some(run => run.x0 <= 10 && run.x1 >= 10));
    assert.ok(maskedCurve.columnEvidence.find(item => item.x === 10).unknown);
    // 低响应列仍参与同一条链：轨迹列数与跟踪域一致。
    assert.equal(curve.columnEvidence.length, curve.columns);
});
test("粗笔同分不同画法不被拒绝：所有近优读法分值一致时直接定分", () => {
    const layout = mainLayout();
    const thick = coordinatePage("same-score", layout, { curvePixels: CANONICAL_CURVE, brush: 2, markA: true });
    const { curve } = runCurve(layout, thick);
    assert.equal(curve.status, "graded");
    assert.equal(curve.grade.score, 14);
    assert.equal(curve.scoreDiverse, false);
    assert.ok(!curve.reasons.includes("curve_ambiguous"));
});
test("余量内存在不同分值读法时进入复核，并给出确实可见的辨识锚点", () => {
    const layout = ambLayout();
    const spec = curveQuestion(layout, "acq");
    const page = ambPage("ambiguous", layout);
    const curve = analyzeCurve(spec, page);
    assert.equal(curve.status, "review");
    assert.ok(curve.reasons.includes("curve_ambiguous"));
    assert.equal(curve.scoreDiverse, true);
    const scores = curve.candidates.map(candidate => candidate.score).sort((a, b) => a - b);
    assert.deepEqual(scores, [4, 8]);
    assert.ok(curve.suggestions.length >= 2);
    for (const suggestion of curve.suggestions) {
        assert.ok(suggestion.weight > 0.05);
        assert.ok(suggestion.resolving);
        assert.ok(suggestion.scores.length === 1);
    }
    // 结果确定性：同一张量两次计算摘要一致。
    assert.deepEqual(analyzeCurve(spec, page), curve);
    const upper = evaluateCurveAnchor(spec, page, AMB_ANCHOR_UPPER);
    assert.equal(upper.verdict, "sufficient");
    assert.equal(upper.grade?.score, 8);
    assert.deepEqual(upper.compatibleScores, [8]);
    const lower = evaluateCurveAnchor(spec, page, AMB_ANCHOR_LOWER);
    assert.equal(lower.verdict, "sufficient");
    assert.equal(lower.grade?.score, 4);
    const shared = evaluateCurveAnchor(spec, page, AMB_ANCHOR_SHARED);
    assert.equal(shared.verdict, "insufficient");
    assert.deepEqual(shared.compatibleScores.sort((a, b) => a - b), [4, 8]);
    assert.ok(shared.betterSuggestions.length > 0);
    assert.ok(shared.betterSuggestions.every(item => item.resolving));
    const empty = evaluateCurveAnchor(spec, page, AMB_ANCHOR_EMPTY);
    assert.equal(empty.verdict, "unsupported");
    assert.ok(empty.reason);
    // 锚点不能借另一页的证据：只有上轨的页面解释不了下轨锚点。
    const singleUpper = coordinatePage("single-upper", layout, {
        trackRows: [AMB_UPPER_ROW], trackX0: 2, trackX1: 18, markA: false,
    });
    const borrowed = evaluateCurveAnchor(spec, singleUpper, AMB_ANCHOR_LOWER);
    assert.equal(borrowed.verdict, "unsupported");
    // 越出作图区的锚点同样不被当前证据解释。
    const outside = evaluateCurveAnchor(spec, page, { x: 10, y: 99 });
    assert.equal(outside.verdict, "unsupported");
});
test("曲线工作量与临时表计入批次预算，资源不足时按预算拒绝而非静默扩容", () => {
    const layout = ambLayout();
    const page = ambPage("budget", layout);
    assert.throws(() => planPages(layout, [page], "auto", { scratchBytes: 0, visits: 4_000_000 }), /曲线归约临时表超过批次预算/);
    assert.throws(() => planPages(layout, [page], "sparse", { scratchBytes: 4 * 1024 * 1024, visits: 1 }), /超过批次预算/);
});
test("主校验集与歧义校验集的样页真值和算子判读一致（含跨路径摘要）", () => {
    const main = mainSuite("curve-operator-main");
    const layout = mainLayout();
    for (const sample of main.samples) {
        const [plan] = planPages(layout, [sample.page], "auto", DEFAULT_BUDGET);
        const result = runPage(layout, plan);
        const labels = new Map(sample.labels.map(label => [label.question, label]));
        for (const question of result.questions) {
            const label = labels.get(question.id);
            if (question.curve && label.curve) {
                if (label.curve.score !== undefined) {
                    assert.equal(question.curve.grade.score, label.curve.score, `${sample.page.id}/${question.id}`);
                }
                for (const reason of label.curve.reasons ?? []) {
                    assert.ok(question.reasons.includes(reason), `${sample.page.id}/${question.id} 缺原因 ${reason}：${question.reasons}`);
                }
            }
            else {
                assert.deepEqual(question.marks.sort(), label.marks.sort());
                assert.equal(question.kind, label.kind);
            }
        }
    }
    const ambSuiteData = ambSuite("curve-operator-amb");
    const ambLayoutValue = ambLayout();
    for (const sample of ambSuiteData.samples) {
        const [plan] = planPages(ambLayoutValue, [sample.page], "auto", DEFAULT_BUDGET);
        const result = runPage(ambLayoutValue, plan);
        const labels = new Map(sample.labels.map(label => [label.question, label]));
        for (const question of result.questions) {
            const label = labels.get(question.id);
            if (question.curve && label.curve) {
                if (label.curve.score !== undefined) {
                    assert.equal(question.curve.grade.score, label.curve.score, `${sample.page.id}/${question.id}`);
                }
                for (const reason of label.curve.reasons ?? []) {
                    assert.ok(question.reasons.includes(reason), `${sample.page.id}/${question.id} 缺原因 ${reason}`);
                }
            }
            else {
                assert.deepEqual(question.marks.sort(), label.marks.sort());
                assert.equal(question.kind, label.kind);
            }
        }
    }
});
test("曲线结果只包含一个完整逐列轨迹，候选历史保持稀疏", () => {
    const layout = ambLayout();
    const curve = analyzeCurve(curveQuestion(layout, "acq"), ambPage("history", layout));
    assert.equal(curve.best.trace?.length, curve.columns);
    const traceCoordinates = new Set(curve.best.trace.map(point => `${point.x},${point.y}`));
    assert.ok(traceCoordinates.size >= curve.columns - 2);
    for (const candidate of curve.candidates) {
        assert.equal(candidate.trace, undefined);
    }
    assert.equal(AMB_UPPER_ROW > 0 && AMB_LOWER_ROW > AMB_UPPER_ROW, true);
});
