import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "../service.js";
import { packet, request } from "../scenarios.js";
import {
  AMB_ANCHOR_EMPTY,
  AMB_ANCHOR_SHARED,
  AMB_ANCHOR_UPPER,
  ambLayout,
  ambPage,
  ambSuite,
  mainLayout,
  mainSuite,
} from "../curve-scenarios.js";

// 上线前核对：同一张合成坐标纸分别验证网格线干扰、遮挡（允许/越限）、
// 同分不同画法，以及人工锚点对后续判分条件的核对；全程经过真实 HTTP 入口与账本重启。
const directory = await mkdtemp(join(tmpdir(), "curve-accept-"));
let server: Awaited<ReturnType<typeof launch>> | undefined;
try {
  server = await launch(directory, "dist/transport/main.js");
  let origin = server.origin;

  // ---- 主坐标纸版式与校验集（含涂格题同批） ----
  const rawMain = JSON.parse(readFileSync("fixtures/curve-layout.json", "utf8"));
  const registeredMain = await request(origin, "/layouts", rawMain);
  assert.equal(registeredMain.status, 201, JSON.stringify(registeredMain.value));
  const main = mainLayout();
  const suite = mainSuite("curve-accept-main", main);
  const suitePosted = await request(origin, "/suites", suite);
  assert.equal(suitePosted.status, 201, JSON.stringify(suitePosted.value));
  const qualification = await request(origin, "/qualifications", { suite: suite.id, kernel: "auto" });
  assert.equal(qualification.status, 201);
  assert.equal(qualification.value.data.passed, true, JSON.stringify(qualification.value.data.blockers));
  const released = await request(origin, "/releases", {
    layout: { id: main.id, revision: main.revision },
    generation: 0,
    certificate: qualification.value.data.certificate,
  });
  assert.equal(released.status, 201, JSON.stringify(released.value));

  const mainPages = suite.samples.map(sample => sample.page);
  const mainInput = { id: "curve-main", mode: "live", layout: main.id, pages: mainPages };
  const submitted = await request(origin, "/runs", mainInput);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.value));
  assert.deepEqual(submitted.value.data.outcomes, { marked: 10, blank: 1, review: 1 });

  const gridPage = await request(origin, "/runs/curve-main/pages/sheet-grid");
  const gridCq = gridPage.value.questions.find((q: { id: string }) => q.id === "cq");
  assert.equal(gridCq.kind, "marked");
  assert.equal(gridCq.curve.grade.score, 14);
  assert.deepEqual(gridCq.curve.grade.items.map((i: { id: string; satisfied: boolean }) => [i.id, i.satisfied]), [
    ["read-x2", true],
    ["read-x7", true],
    ["trend-up", true],
  ]);
  const gridMc = gridPage.value.questions.find((q: { id: string }) => q.id === "mc1");
  assert.deepEqual(gridMc.marks, ["A"]);

  const occludedPage = await request(origin, "/runs/curve-main/pages/sheet-occluded");
  const occludedCq = occludedPage.value.questions.find((q: { id: string }) => q.id === "cq");
  assert.equal(occludedCq.curve.grade.score, 14);
  assert.deepEqual(occludedCq.curve.unknownRuns, [{ x0: 24, x1: 26, length: 3 }]);

  const overgapPage = await request(origin, "/runs/curve-main/pages/sheet-overgap");
  const overgapCq = overgapPage.value.questions.find((q: { id: string }) => q.id === "cq");
  assert.equal(overgapCq.kind, "review");
  assert.ok(overgapCq.reasons.includes("curve_occlusion"));
  assert.equal(overgapCq.curve.gapViolation.length, 6);

  const samePage = await request(origin, "/runs/curve-main/pages/sheet-same");
  const sameCq = samePage.value.questions.find((q: { id: string }) => q.id === "cq");
  assert.equal(sameCq.kind, "marked");
  assert.equal(sameCq.curve.grade.score, 14);
  assert.equal(sameCq.curve.scoreDiverse, false);

  // 紧凑二进制报文同样承载曲线批次，并得到相同计数。
  const packed = packet({ id: "curve-main-packed", mode: "live", layout: main.id, pages: mainPages });
  const packedRun = await request(origin, "/runs", packed);
  assert.equal(packedRun.status, 201, JSON.stringify(packedRun.value));
  assert.deepEqual(packedRun.value.data.outcomes, submitted.value.data.outcomes);
  const packedGrid = await request(origin, "/runs/curve-main-packed/pages/sheet-grid");
  assert.equal(packedGrid.value.questions.find((q: { id: string }) => q.id === "cq").curve.grade.score, 14);

  // ---- 歧义读法版式：校验、发布、在线批次 ----
  const amb = ambLayout();
  const ambLayoutPosted = await request(origin, "/layouts", amb);
  assert.equal(ambLayoutPosted.status, 201, JSON.stringify(ambLayoutPosted.value));
  const ambSuiteData = ambSuite("curve-accept-amb", amb);
  assert.equal((await request(origin, "/suites", ambSuiteData)).status, 201);
  const ambProof = await request(origin, "/qualifications", { suite: ambSuiteData.id, kernel: "auto" });
  assert.equal(ambProof.value.data.passed, true, JSON.stringify(ambProof.value.data.blockers));
  assert.equal((await request(origin, "/releases", {
    layout: { id: amb.id, revision: amb.revision },
    generation: 0,
    certificate: ambProof.value.data.certificate,
  })).status, 201);

  const tensor = ambPage("amb-clean", amb);
  const ambInput = { id: "curve-amb", mode: "live", layout: amb.id, pages: [tensor] };
  const ambRun = await request(origin, "/runs", ambInput);
  assert.equal(ambRun.status, 201, JSON.stringify(ambRun.value));
  assert.deepEqual(ambRun.value.data.outcomes, { marked: 1, blank: 0, review: 1 });

  const queue = await request(origin, "/runs/curve-amb/reviews?state=pending");
  const item = queue.value.items.find((i: { question: string }) => i.question === "acq");
  assert.ok(item);
  assert.equal(item.curve.scoreDiverse, true);
  assert.ok(item.curve.suggestions.length > 0);
  const evidence: string = item.evidence;
  const anchorCheck = (anchor: { x: number; y: number }) =>
    request(origin, "/anchor-checks", {
      run: "curve-amb", page: "amb-clean", question: "acq", evidence, anchor, tensor,
    });

  const shared = await anchorCheck(AMB_ANCHOR_SHARED);
  assert.equal(shared.status, 200);
  assert.equal(shared.value.verdict, "insufficient");
  assert.deepEqual(shared.value.compatibleScores.sort((a: number, b: number) => a - b), [4, 8]);
  assert.ok(shared.value.betterSuggestions.length > 0);

  const upper = await anchorCheck(AMB_ANCHOR_UPPER);
  assert.equal(upper.value.verdict, "sufficient");
  assert.equal(upper.value.grade.score, 8);

  const empty = await anchorCheck(AMB_ANCHOR_EMPTY);
  assert.equal(empty.value.verdict, "unsupported");

  // 登记老师选定的可见锚点（带原始张量由当前证据复算）。
  const reviewBody = {
    run: "curve-amb", page: "amb-clean", question: "acq", reviewer: "curve-teacher",
    evidence, anchor: AMB_ANCHOR_UPPER, tensor,
  };
  const reviewed = await request(origin, "/reviews", reviewBody);
  assert.equal(reviewed.status, 201, JSON.stringify(reviewed.value));
  assert.equal(reviewed.value.data.curve.verdict, "sufficient");
  assert.equal(reviewed.value.data.curve.score, 8);
  const reviewedRetry = await request(origin, "/reviews", reviewBody);
  assert.equal(reviewedRetry.status, 200);
  assert.equal(reviewedRetry.value.replay, true);

  const detail = await request(origin, "/reviews/curve-amb/amb-clean/acq");
  assert.equal(detail.status, 200);
  assert.equal(detail.value.original.kind, "review");
  assert.equal(detail.value.original.curve.status, "review");
  assert.equal(detail.value.resolution.curve.verdict, "sufficient");

  const resolvedQueue = await request(origin, "/runs/curve-amb/reviews?state=all");
  assert.deepEqual(resolvedQueue.value.outcomes, { marked: 2, blank: 0, review: 0 });
  assert.equal(resolvedQueue.value.unresolved, 0);

  // ---- 重启服务：账本中的锚点标注、原始判读与复算仍可查询 ----
  await server.close();
  server = await launch(directory, "dist/transport/main.js");
  origin = server.origin;
  const restoredDetail = await request(origin, "/reviews/curve-amb/amb-clean/acq");
  assert.equal(restoredDetail.value.resolution.curve.score, 8);
  const restoredPage = await request(origin, "/runs/curve-amb/pages/amb-clean");
  assert.equal(restoredPage.value.questions.find((q: { id: string }) => q.id === "acq").kind, "review");
  const ambReplay = await request(origin, "/replays", ambInput);
  assert.equal(ambReplay.value.matches, true, JSON.stringify(ambReplay.value.pages));
  const mainReplay = await request(origin, "/replays", mainInput);
  assert.equal(mainReplay.value.matches, true);

  console.log("曲线坐标纸工作台已核对网格干扰、遮挡、同分不同读法、锚点消歧、重启恢复与复算");
} finally {
  try {
    await server?.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
