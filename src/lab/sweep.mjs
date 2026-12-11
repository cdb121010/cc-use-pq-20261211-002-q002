
import { execute } from './run.mjs';
import { normalizeCase } from './case.mjs';
import { EvidenceError, insist, integer } from '../protocol.mjs';

const limitMaximum = 8160;

export function sweepPlan(value, radius) {
    integer(radius, 1, 4, '边界扫描半径');
    const origin = normalizeCase(value);
    const first = Math.max(1, origin.limit - radius);
    const last = Math.min(limitMaximum, origin.limit + radius);
    const plan = [];
    for (let limit = first; limit <= last; limit++) {
        plan.push({
            ...origin,
            name: 'sweep-' + limit,
            limit,
        });
    }
    return { origin, first, last, plan };
}

function publicTrial(run) {
    const { id, input, report } = run;
    const terminal = report.terminal;
    return {
        id,
        limit: input.limit,
        status: report.status,
        qualified: report.qualified,
        terminal: terminal.kind,
        draftSum: report.draft?.sum ?? null,
        publishedSum: report.published?.sum ?? null,
        changedPublication: report.changes.published.length !== 0,
        samplingComplete: report.sampling.complete,
        unobservedStages: report.sampling.gaps.map(({ mark, ordinal }) => ({ mark, ordinal })),
    };
}

function gaps(trials) {
    const intervals = [];
    let start = null;
    let previous = null;
    for (const row of trials) {
        if (!row.qualified) {
            if (start === null) start = row.limit;
            previous = row.limit;
        } else if (start !== null) {
            intervals.push({ start, end: previous });
            start = null;
        }
    }
    if (start !== null) intervals.push({ start, end: previous });
    return intervals;
}

function describeCrossing(rows) {
    const boundaries = [];
    const reversals = [];
    for (let index = 1; index < rows.length; index++) {
        const a = rows[index - 1];
        const b = rows[index];
        if (!a.qualified || !b.qualified) continue;
        if (a.status === 'declined' && b.status === 'published') {
            boundaries.push({
                lastDeclined: a.limit,
                firstPublished: b.limit,
                evidence: [a.id, b.id],
            });
        } else if (a.status === 'published' && b.status === 'declined') {
            reversals.push({ published: a.limit, declined: b.limit, evidence: [a.id, b.id] });
        }
    }
    return { boundaries, reversals };
}

export function reportSweep(series, sampleTotal) {
    insist(Array.isArray(series) && series.length > 0, 'invalid-sweep', '没有边界工况结果。');
    const uncertain = gaps(series);
    const { boundaries, reversals } = describeCrossing(series);
    const unsafe = series.filter((row) => row.status === 'unsafe-publication').map(({ limit, id }) => ({ limit, id }));
    // Rows that ended without a verdict only because a stage fell outside the
    // sampling budget are not evidence of a behavioural gap.  They are still
    // uncertain, but the caller can tell the two apart.
    const budgetLimited = series.filter((row) => !row.qualified && row.samplingComplete === false)
        .map(({ limit, id }) => ({ limit, id }));
    const relied = series.filter((row) => row.qualified);
    const stableDraft = relied.every((row) => row.draftSum === sampleTotal);
    const complete = uncertain.length === 0 && stableDraft;
    let status = 'observed-one-side';
    if (unsafe.length || reversals.length || !stableDraft) {
        status = 'failed-boundary-check';
    } else if (!complete) {
        status = 'indeterminate';
    } else if (boundaries.length === 1) {
        status = 'observed-crossing';
    }
    return {
        status,
        complete,
        region: { first: series[0].limit, last: series.at(-1).limit },
        inspected: series.length,
        boundaries,
        uncertain,
        budgetLimited,
        reversals,
        unsafe,
        stableDraft,
        trials: series,
    };
}

export async function sweep({ artifact, scenario, radius, store, timeoutMs = 1200, sampleBudget }) {
    const { origin, plan } = sweepPlan(scenario, radius);
    const sampleTotal = origin.pixels.reduce((subtotal, pixel) => subtotal + pixel, 0);
    integer(timeoutMs, 100, 5000, '单轮时间预算');
    const wallMaximum = Math.min((timeoutMs + 60) * plan.length, 10_000);
    const deadline = Date.now() + wallMaximum;
    const series = [];
    for (const input of plan) {
        const remaining = Math.min(timeoutMs, deadline - Date.now());
        if (remaining < 100) {
            series.push({ limit: input.limit, status: 'sweep-budget', qualified: false, id: null });
            continue;
        }
        let bundle;
        try {
            bundle = await execute({ artifact, scenario: input, timeoutMs: remaining, sampleBudget });
        } catch (error) {
            if (!(error instanceof EvidenceError) || error.code !== 'execution-timeout') throw error;
            series.push({ limit: input.limit, status: error.code, qualified: false, id: null });
            continue;
        }
        await store.put(bundle);
        series.push(publicTrial(bundle));
    }
    return { artifact, around: origin.limit, ...reportSweep(series, sampleTotal) };
}

