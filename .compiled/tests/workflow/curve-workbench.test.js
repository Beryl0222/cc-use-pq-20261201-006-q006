import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workbench } from "../../src/workbench/workbench.js";
import { AMB_ANCHOR_EMPTY, AMB_ANCHOR_SHARED, AMB_ANCHOR_UPPER, ambLayout, ambPage, ambSuite, mainLayout, mainSuite, } from "../curve-scenarios.js";
function directory(t) {
    const dir = mkdtempSync(join(tmpdir(), "curve-wb-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
test("曲线题与涂格题同批：校验发布、锚点登记、重启恢复与复算，旧证据仍可查询", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    // 主坐标纸版式 + 三张必核卷（网格干扰/遮挡/同分画法）+ 偏移与无标记卷。
    const main = mainLayout();
    w.registerLayout(main);
    const suite = mainSuite("curve-main-suite", main);
    const summary = w.registerSuite(suite).data;
    assert.deepEqual(summary.counts, { clean: 3, offset: 1, masked: 2 });
    assert.deepEqual(summary.labels, { blank: 1, marked: 10, review: 1 });
    const proof = w.verify({ suite: "curve-main-suite", kernel: "auto" }).data;
    assert.equal(proof.passed, true, `主曲线校验未通过：${proof.blockers.join(",")}`);
    w.publish({ layout: { id: main.id, revision: main.revision }, generation: 0, certificate: proof.certificate });
    const mainSource = { id: "curve-main-run", mode: "live", layout: main.id, pages: suite.samples.map(sample => sample.page) };
    const submitted = w.submit(mainSource);
    assert.equal(submitted.replay, false);
    assert.deepEqual(submitted.data.outcomes, { marked: 10, blank: 1, review: 1 });
    const pending = w.queue("curve-main-run", 0, 50, true);
    const overgap = pending.items.find(item => item.page === "sheet-overgap");
    assert.ok(overgap);
    assert.ok(overgap.reasons.includes("curve_occlusion"));
    assert.ok(overgap.curve);
    const gridPage = w.page("curve-main-run", "sheet-grid");
    const mc = gridPage.questions.find(question => question.id === "mc1");
    assert.deepEqual(mc.marks, ["A"]);
    assert.equal(mc.kind, "marked");
    const gridCq = gridPage.questions.find(question => question.id === "cq");
    assert.equal(gridCq.curve?.grade.score, 14);
    // 歧义小板：独立版式、校验集与发布代。
    const amb = ambLayout();
    w.registerLayout(amb);
    const ambSuiteData = ambSuite("curve-amb-suite", amb);
    w.registerSuite(ambSuiteData);
    const ambProof = w.verify({ suite: "curve-amb-suite", kernel: "auto" }).data;
    assert.equal(ambProof.passed, true, `歧义曲线校验未通过：${ambProof.blockers.join(",")}`);
    w.publish({ layout: { id: amb.id, revision: amb.revision }, generation: 0, certificate: ambProof.certificate });
    const tensor = ambPage("amb-clean", amb);
    const ambSource = { id: "curve-amb-run", mode: "live", layout: amb.id, pages: [tensor] };
    w.submit(ambSource);
    const queue = w.queue("curve-amb-run", 0, 20, true);
    const item = queue.items.find(entry => entry.question === "acq");
    assert.equal(item.curve?.scoreDiverse, true);
    assert.ok(item.curve?.suggestions.length);
    const evidence = item.evidence;
    const anchorBody = (anchor) => ({
        run: "curve-amb-run",
        page: "amb-clean",
        question: "acq",
        evidence,
        anchor,
        tensor,
    });
    // 老师先选了两条读法共用的粗位置：锚点不足，但系统指出更有辨识力的可见区域。
    const shared = w.anchorCheck(anchorBody(AMB_ANCHOR_SHARED));
    assert.equal(shared.verdict, "insufficient");
    assert.deepEqual(shared.compatibleScores.sort((a, b) => a - b), [4, 8]);
    assert.ok(shared.betterSuggestions.length > 0);
    assert.ok(shared.betterSuggestions.every(suggestion => suggestion.resolving));
    // 改选上轨独有的可见位置：证据支持且收敛到 8 分读法。
    const upperCheck = w.anchorCheck(anchorBody(AMB_ANCHOR_UPPER));
    assert.equal(upperCheck.verdict, "sufficient");
    assert.equal(upperCheck.grade?.score, 8);
    const reviewBody = {
        run: "curve-amb-run", page: "amb-clean", question: "acq", reviewer: "teacher-1",
        evidence, anchor: AMB_ANCHOR_UPPER, tensor,
    };
    const done = w.submitReview(reviewBody);
    assert.equal(done.replay, false);
    assert.equal(done.data.curve?.verdict, "sufficient");
    assert.equal(done.data.curve?.score, 8);
    assert.equal(done.data.kind, "marked");
    const retry = w.submitReview(reviewBody);
    assert.equal(retry.replay, true);
    assert.deepEqual(retry.data.curve, done.data.curve);
    const detail = w.reviewDetail("curve-amb-run", "amb-clean", "acq");
    assert.equal(detail.original.kind, "review");
    assert.equal(detail.original.curve?.status, "review");
    assert.equal(detail.resolution?.curve?.verdict, "sufficient");
    const after = w.queue("curve-amb-run", 0, 20, false);
    assert.deepEqual(after.outcomes, { marked: 2, blank: 0, review: 0 });
    assert.equal(after.unresolved, 0);
    // 证据无法支持的标注位置不得登记（错误码与原因都可区分）。
    assert.throws(() => w.submitReview({ ...reviewBody, anchor: AMB_ANCHOR_EMPTY }), (error) => error.code === "curve_anchor_unsupported");
    // 锚点登记不改变原始判读：页面证据仍是复核态。
    assert.equal(w.page("curve-amb-run", "amb-clean").questions.find(q => q.id === "acq").kind, "review");
    // 锚点不足的标注同样入账，但题目保持待核，队列条目携带该标注与更好建议。
    const insuffSource = { id: "curve-amb-insuff", mode: "live", layout: amb.id, pages: [tensor] };
    w.submit(insuffSource);
    const insuffItem = w.queue("curve-amb-insuff", 0, 20, true).items.find(entry => entry.question === "acq");
    const insuffDone = w.submitReview({
        run: "curve-amb-insuff", page: "amb-clean", question: "acq", reviewer: "teacher-2",
        evidence: insuffItem.evidence, anchor: AMB_ANCHOR_SHARED, tensor,
    });
    assert.equal(insuffDone.data.curve?.verdict, "insufficient");
    assert.equal(insuffDone.data.kind, "review");
    const insuffPending = w.queue("curve-amb-insuff", 0, 20, true);
    assert.equal(insuffPending.unresolved, 1);
    assert.equal(insuffPending.items[0].resolution?.curve?.verdict, "insufficient");
    assert.equal(w.reviewDetail("curve-amb-insuff", "amb-clean", "acq").resolution?.curve?.verdict, "insufficient");
    // 重启后账本恢复人工标注，原始证据与复算能力不变。
    const restarted = new Workbench(dir);
    const restoredDetail = restarted.reviewDetail("curve-amb-run", "amb-clean", "acq");
    assert.equal(restoredDetail.resolution?.curve?.score, 8);
    assert.equal(restoredDetail.original.curve?.candidates.length, 2);
    assert.equal(restarted.queue("curve-amb-run", 0, 20, true).unresolved, 0);
    const restoredInsuff = restarted.reviewDetail("curve-amb-insuff", "amb-clean", "acq");
    assert.equal(restoredInsuff.resolution?.curve?.verdict, "insufficient");
    assert.equal(restarted.queue("curve-amb-insuff", 0, 20, true).unresolved, 1);
    assert.equal(restarted.replay(ambSource).matches, true);
    assert.equal(restarted.replay(insuffSource).matches, true);
    assert.equal(restarted.replay(mainSource).matches, true);
    assert.equal(restarted.page("curve-main-run", "sheet-overgap").questions.find(q => q.id === "cq").reasons.includes("curve_occlusion"), true);
});
