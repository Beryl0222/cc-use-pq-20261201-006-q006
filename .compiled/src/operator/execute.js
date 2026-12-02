import { ContractError, choose } from "../contract.js";
import { decide, evidence } from "./decision.js";
import { geometry } from "./geometry.js";
import { integralPool, sparsePool } from "./kernels.js";
import { checkAlignment, isCurveQuestion } from "./layout.js";
import { analyzeCurve, createRectPool, curveBudget } from "./curve.js";
import { planStripes, stripePool } from "./stripes.js";
export const KERNELS = ["auto", "sparse", "integral", "striped"];
export const DEFAULT_BUDGET = { scratchBytes: 4 * 1024 * 1024, visits: 4_000_000 };
export function readKernel(value) {
    return choose(value === undefined ? "auto" : value, "kernel", KERNELS);
}
function choosePlan(page, data, request, budget) {
    const available = [{
            kernel: "sparse",
            scratchBytes: 0,
            reservedVisits: data.sparseVisits,
        }];
    if (request !== "sparse" && data.integralBytes <= budget.scratchBytes) {
        available.push({ kernel: "integral", scratchBytes: data.integralBytes, reservedVisits: data.integralVisits });
    }
    if (request === "auto" || request === "striped") {
        const stripes = planStripes(page, data, budget.scratchBytes);
        if (stripes) {
            available.push({
                kernel: "striped",
                scratchBytes: stripes.bytes,
                reservedVisits: stripes.visits,
                stripes,
            });
        }
    }
    const candidates = available
        .filter(plan => plan.reservedVisits <= budget.visits && (request === "auto" || plan.kernel === request))
        .sort((a, b) => a.reservedVisits - b.reservedVisits || a.scratchBytes - b.scratchBytes);
    if (!candidates.length) {
        throw new ContractError("operator_budget", `页面 ${page.id} 的 ${request} 归约超过批次预算`);
    }
    return candidates[0];
}
export function planPages(layout, pages, kernel, budget) {
    const plans = [];
    let availableVisits = budget.visits;
    for (const page of pages) {
        checkAlignment(layout, page);
        const data = geometry(layout, page);
        const curve = curveBudget(layout, page);
        if (curve.scratchBytes > budget.scratchBytes) {
            throw new ContractError("operator_budget", `页面 ${page.id} 的曲线归约临时表超过批次预算`);
        }
        const pageBudget = {
            scratchBytes: budget.scratchBytes,
            visits: availableVisits - curve.visits,
        };
        const selected = choosePlan(page, data, kernel, pageBudget);
        availableVisits -= selected.reservedVisits + curve.visits;
        plans.push({
            page,
            data,
            ...selected,
            reservedVisits: selected.reservedVisits + curve.visits,
            scratchBytes: Math.max(selected.scratchBytes, curve.scratchBytes),
        });
    }
    return plans;
}
function pooler(plan) {
    switch (plan.kernel) {
        case "integral":
            return integralPool(plan.page);
        case "striped":
            return stripePool(plan.page, plan.data, plan.stripes);
        case "sparse":
            return window => sparsePool(plan.page, window);
    }
}
export function runPage(layout, plan) {
    const questions = new Array(layout.questions.length);
    // 涂格题归约表与曲线证据表分阶段使用，避免大图临时表峰值叠加。
    {
        const pool = pooler(plan);
        layout.questions.forEach((question, index) => {
            if (isCurveQuestion(question)) {
                return;
            }
            const choices = question.choices.map((choice, position) => {
                const window = plan.data.windows[index][position];
                return evidence(choice.id, window, pool(window));
            });
            questions[index] = decide(question, layout.rule, choices);
        });
    }
    const curveIndexes = layout.questions
        .flatMap((question, index) => (isCurveQuestion(question) ? [{ question, index }] : []));
    if (curveIndexes.length) {
        const curvePool = createRectPool(plan.page);
        for (const { question, index } of curveIndexes) {
            const curve = analyzeCurve(question.curve, plan.page, curvePool);
            questions[index] = {
                id: question.id,
                kind: curve.status === "review" ? "review" : curve.grade.score > 0 ? "marked" : "blank",
                reasons: curve.reasons,
                marks: [],
                choices: [],
                curve,
            };
        }
    }
    return {
        id: plan.page.id,
        kernel: plan.kernel,
        scratchBytes: plan.scratchBytes,
        reservedVisits: plan.reservedVisits,
        pixelVisits: plan.reservedVisits,
        questions,
    };
}
