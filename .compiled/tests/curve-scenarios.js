import { readFileSync } from "node:fs";
import { readLayout, isCurveQuestion } from "../src/operator/layout.js";
export const PAPER_LOGIT = -6;
export const GRID_LOGIT = 2.2;
export const INK_LOGIT = 6;
/** 主坐标纸版式（网格干扰 / 遮挡 / 同分画法三张核对卷共用同一张纸）。 */
export function mainLayout(revision = 1) {
    const raw = JSON.parse(readFileSync("fixtures/curve-layout.json", "utf8"));
    return readLayout({ ...raw, revision });
}
/** 专为“两条不同读法 + 人工锚点”构造的小板：两条等强平行轨迹。 */
export function ambLayout() {
    return readLayout({
        id: "ambpaper",
        revision: 1,
        width: 20,
        height: 16,
        maxShift: 1,
        rule: { minCoverage: 0.75, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
        questions: [
            {
                id: "amc",
                maxMarks: 1,
                choices: [
                    { id: "M1", core: { x0: 14, y0: 13, x1: 17, y1: 15 }, border: 1 },
                    { id: "M2", core: { x0: 2, y0: 13, x1: 5, y1: 15 }, border: 1 },
                ],
            },
            {
                id: "acq",
                kind: "curve",
                curve: {
                    plot: { x0: 2, y0: 2, x1: 18, y1: 12 },
                    xTicks: [
                        { value: 0, at: 2 },
                        { value: 1, at: 6 },
                        { value: 2, at: 10 },
                        { value: 3, at: 14 },
                        { value: 4, at: 18 },
                    ],
                    yTicks: [
                        { value: -1, at: 15 },
                        { value: 0, at: 10 },
                        { value: 1, at: 6 },
                        { value: 2, at: 2 },
                    ],
                    background: { x0: 7, y0: 12, x1: 13, y1: 15 },
                    passX: { from: 0, to: 4 },
                    maxStep: 0,
                    maxGap: 2,
                    coreRadius: 0,
                    anchorRadius: 2,
                    evidenceMargin: 0.5,
                    gradeTolerance: 0.1,
                    items: [
                        { id: "upper", type: "reading", at: 2, yMin: 0.5, yMax: 1.5, points: 6 },
                        { id: "lower", type: "reading", at: 2, yMin: -0.5, yMax: 0.5, points: 2 },
                        { id: "flat", type: "trend", from: 0, to: 4, direction: "flat", points: 2 },
                    ],
                },
            },
        ],
    });
}
/** 主坐标纸上的标准曲线（参考像素折线）：先沿 y=2 网格线，再斜升到 y=4 网格线并水平。 */
export const CANONICAL_CURVE = [
    [10, 28],
    [14, 23],
    [18, 23],
    [22, 18],
    [30, 13],
    [42, 13],
];
/** 歧义小板的两条平行轨迹行（参考像素行）。 */
export const AMB_UPPER_ROW = 6;
export const AMB_LOWER_ROW = 10;
export const AMB_TRACK_X0 = 2;
export const AMB_TRACK_X1 = 17;
export const AMB_ANCHOR_UPPER = { x: 10, y: AMB_UPPER_ROW };
export const AMB_ANCHOR_LOWER = { x: 10, y: AMB_LOWER_ROW };
export const AMB_ANCHOR_SHARED = { x: 10, y: 8 };
export const AMB_ANCHOR_EMPTY = { x: 12, y: 3 };
function paintDisk(set, x, y, radius, value) {
    for (let oy = -radius; oy <= radius; oy++) {
        for (let ox = -radius; ox <= radius; ox++) {
            if (ox * ox + oy * oy <= radius * radius + 0.5) {
                set(x + ox, y + oy, value);
            }
        }
    }
}
function paintPolyline(set, points, brush) {
    for (let i = 0; i + 1 < points.length; i++) {
        const [x0, y0] = points[i];
        const [x1, y1] = points[i + 1];
        const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
        for (let step = 0; step <= steps; step++) {
            const t = step / steps;
            const x = Math.round(x0 + (x1 - x0) * t);
            const y = Math.round(y0 + (y1 - y0) * t);
            paintDisk(set, x, y, brush, INK_LOGIT);
        }
    }
}
/** 在空白热图上绘制同一张合成坐标纸：纸面、印刷网格、学生笔迹、遮挡与涂格。 */
export function coordinatePage(id, layout, options = {}) {
    const dx = options.dx ?? 0;
    const dy = options.dy ?? 0;
    const logits = new Array(layout.width * layout.height)
        .fill(options.backgroundLogit ?? PAPER_LOGIT);
    const set = (rx, ry, value) => {
        const x = rx + dx;
        const y = ry + dy;
        if (x >= 0 && x < layout.width && y >= 0 && y < layout.height) {
            logits[y * layout.width + x] = value;
        }
    };
    const curveQuestion = layout.questions.find(isCurveQuestion);
    if (options.grid !== false && curveQuestion) {
        const spec = curveQuestion.curve;
        for (const tick of spec.xTicks) {
            for (let ry = 0; ry < spec.plot.y1; ry++) {
                set(tick.at, ry, GRID_LOGIT);
            }
        }
        for (const tick of spec.yTicks) {
            for (let rx = 0; rx < layout.width; rx++) {
                set(rx, tick.at, GRID_LOGIT);
            }
        }
    }
    if (options.markA) {
        const choice = layout.questions.find(question => question.id === "mc1")?.choices[0]
            ?? layout.questions.flatMap(question => question.choices)[0];
        if (choice) {
            for (let y = choice.core.y0; y < choice.core.y1; y++) {
                for (let x = choice.core.x0; x < choice.core.x1; x++) {
                    set(x, y, INK_LOGIT);
                }
            }
        }
    }
    if (options.maskChoice) {
        const choice = layout.questions.flatMap(question => question.choices)
            .find(item => item.id === options.maskChoice);
        if (choice) {
            for (let y = choice.core.y0; y < choice.core.y1; y++) {
                for (let x = choice.core.x0; x < choice.core.x1; x++) {
                    set(x, y, null);
                }
            }
        }
    }
    if (options.curvePixels) {
        paintPolyline(set, options.curvePixels, options.brush ?? 1);
    }
    if (options.trackRows) {
        const x0 = options.trackX0 ?? 0;
        const x1 = options.trackX1 ?? layout.width;
        for (const row of options.trackRows) {
            for (let x = x0; x < x1; x++) {
                paintDisk(set, x, row, options.brush ?? 0, INK_LOGIT);
            }
        }
    }
    if (options.mask) {
        const rect = options.mask;
        for (let ry = rect.y0; ry < rect.y1; ry++) {
            for (let rx = rect.x0; rx < rect.x1; rx++) {
                set(rx, ry, null);
            }
        }
    }
    return { id, width: layout.width, height: layout.height, dx, dy, logits };
}
function mcLabel(marked) {
    return marked
        ? { question: "mc1", kind: "marked", marks: ["A"] }
        : { question: "mc1", kind: "blank", marks: [] };
}
const MAIN_FULL_CURVE = {
    score: 14,
    satisfied: ["read-x2", "read-x7", "trend-up"],
    status: "marked",
};
/** 上线前三张必核卷 + 偏移卷：网格干扰、遮挡（允许/越限）、同分粗笔读法。 */
export function mainSuite(suiteId, layout = mainLayout()) {
    const samples = [
        {
            group: "clean",
            page: coordinatePage("sheet-grid", layout, { curvePixels: CANONICAL_CURVE, brush: 1, markA: true }),
            labels: [mcLabel(true), { question: "cq", kind: "marked", marks: [], curve: MAIN_FULL_CURVE }],
        },
        {
            group: "offset",
            page: coordinatePage("sheet-offset", layout, {
                dx: 1, dy: -1, curvePixels: CANONICAL_CURVE, brush: 1, markA: true,
            }),
            labels: [mcLabel(true), { question: "cq", kind: "marked", marks: [], curve: MAIN_FULL_CURVE }],
        },
        {
            group: "masked",
            page: coordinatePage("sheet-occluded", layout, {
                curvePixels: CANONICAL_CURVE,
                brush: 1,
                markA: true,
                mask: { x0: 24, y0: 3, x1: 27, y1: 35 },
            }),
            labels: [mcLabel(true), { question: "cq", kind: "marked", marks: [], curve: MAIN_FULL_CURVE }],
        },
        {
            group: "masked",
            page: coordinatePage("sheet-overgap", layout, {
                curvePixels: CANONICAL_CURVE,
                brush: 1,
                markA: true,
                mask: { x0: 20, y0: 3, x1: 26, y1: 35 },
            }),
            labels: [
                mcLabel(true),
                { question: "cq", kind: "review", marks: [], curve: { status: "review", reasons: ["curve_occlusion"] } },
            ],
        },
        {
            group: "clean",
            page: coordinatePage("sheet-same", layout, { curvePixels: CANONICAL_CURVE, brush: 2, markA: true }),
            labels: [mcLabel(true), { question: "cq", kind: "marked", marks: [], curve: MAIN_FULL_CURVE }],
        },
        {
            group: "clean",
            page: coordinatePage("sheet-nomark", layout, { curvePixels: CANONICAL_CURVE, brush: 1, markA: false }),
            labels: [mcLabel(false), { question: "cq", kind: "marked", marks: [], curve: MAIN_FULL_CURVE }],
        },
    ];
    return {
        id: suiteId,
        layout: { id: layout.id, revision: layout.revision },
        samples: samples.map(sample => ({ group: sample.group, page: sample.page, labels: sample.labels })),
    };
}
/** 歧义小板的样页：两条等强平行轨迹给出不同分值读法。 */
export function ambPage(pageId = "amb-page", layout = ambLayout(), shifted = false) {
    return coordinatePage(pageId, layout, {
        dx: shifted ? 1 : 0,
        dy: 0,
        trackRows: [AMB_UPPER_ROW, AMB_LOWER_ROW],
        trackX0: AMB_TRACK_X0,
        trackX1: AMB_TRACK_X1 + 1,
        markA: true,
    });
}
/** 锚点核对/登记使用的歧义批次输入（原始张量由调用方保留并回传）。 */
export function ambSuite(suiteId, layout = ambLayout()) {
    const twoTrackLabels = [
        { question: "amc", kind: "marked", marks: ["M1"] },
        {
            question: "acq",
            kind: "review",
            marks: [],
            curve: {
                score: 8,
                status: "review",
                reasons: ["curve_ambiguous"],
                anchor: { x: AMB_ANCHOR_UPPER.x, y: AMB_ANCHOR_UPPER.y, verdict: "sufficient" },
            },
        },
    ];
    const singleUpperPage = coordinatePage("amb-single", layout, {
        trackRows: [AMB_UPPER_ROW],
        trackX0: AMB_TRACK_X0,
        trackX1: AMB_TRACK_X1 + 1,
        markA: false,
    });
    const maskedMarkPage = coordinatePage("amb-masked-mark", layout, {
        trackRows: [AMB_UPPER_ROW, AMB_LOWER_ROW],
        trackX0: AMB_TRACK_X0,
        trackX1: AMB_TRACK_X1 + 1,
        markA: true,
        maskChoice: "M1",
    });
    return {
        id: suiteId,
        layout: { id: layout.id, revision: layout.revision },
        samples: [
            { group: "clean", page: ambPage("amb-clean", layout), labels: twoTrackLabels },
            { group: "offset", page: ambPage("amb-offset", layout, true), labels: twoTrackLabels },
            {
                group: "masked",
                page: maskedMarkPage,
                labels: [
                    { question: "amc", kind: "review", marks: [] },
                    { question: "acq", kind: "review", marks: [], curve: { status: "review", reasons: ["curve_ambiguous"] } },
                ],
            },
            {
                group: "clean",
                page: singleUpperPage,
                labels: [
                    { question: "amc", kind: "blank", marks: [] },
                    {
                        question: "acq",
                        kind: "marked",
                        marks: [],
                        curve: { score: 8, satisfied: ["upper", "flat"], status: "marked" },
                    },
                ],
            },
        ],
    };
}
