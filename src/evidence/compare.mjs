
import { same } from './canonical.mjs';
import { verifyBundle } from './bundle.mjs';

function firstStageDifference(left, right) {
    // Reported stage tags are independent of whether their sample fit in the
    // budget.  A trailing event that only one side still holds is not a
    // confirmed difference when the other side stopped storing callbacks.
    const omitted = { left: left.sampling.omitted, right: right.sampling.omitted };
    for (let index = 0; index < Math.max(left.observations.length, right.observations.length); index++) {
        const a = left.observations[index];
        const b = right.observations[index];
        if (!a || !b) {
            if ((!a && omitted.left > 0) || (!b && omitted.right > 0)) return null;
            return { ordinal: index + 1, left: a?.mark ?? null, right: b?.mark ?? null };
        }
        if (a.mark !== b.mark) return { ordinal: index + 1, left: a.mark, right: b.mark };
    }
    return null;
}

function firstDataChange(left, right) {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (a.mark !== b.mark) break;
        // A stage that was reported but not sampled cannot confirm or refute
        // a byte-level difference; only a pair of samples can.
        if (!a.sampled || !b.sampled) continue;
        if (a.bytes !== b.bytes) {
            return { ordinal: index + 1, stage: a.mark, left: a.bytes, right: b.bytes };
        }
    }
    return null;
}

function site(point) {
    return point?.locationVerified ? point.frames[0] : null;
}

function stageSamples(left, right) {
    const result = [];
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (a.mark !== b.mark) break;
        result.push({
            ordinal: index + 1,
            mark: a.mark,
            sampled: a.sampled && b.sampled,
            left: sampledSite(a),
            right: sampledSite(b),
        });
    }
    return result;
}

function sampledSite(point) {
    return point?.sampled ? site(point) : null;
}

function terminalKey(terminal) {
    return terminal.kind === 'returned'
        ? { kind: terminal.kind, value: terminal.value }
        : { kind: terminal.kind, reason: terminal.reason };
}

function unsampledStages(report, side) {
    const result = report.sampling.gaps.map(({ ordinal, mark, locationVerified }) =>
        ({ side, ordinal, mark, locationVerified }));
    if (report.sampling.omitted > 0) {
        result.push({ side, ordinal: null, mark: null, omitted: report.sampling.omitted });
    }
    return result;
}

export function compareBundles(a, b) {
    const { bundle: left } = verifyBundle(a);
    const { bundle: right } = verifyBundle(b);
    const comparableInput = left.inputFingerprint === right.inputFingerprint;
    const comparableRuntime = same(left.runtime, right.runtime);
    const reasons = [];
    if (!comparableInput) reasons.push('different-input');
    if (!comparableRuntime) reasons.push('different-runtime');
    const context = {
        left: { id: left.id, artifact: left.origin.artifact, status: left.report.status },
        right: { id: right.id, artifact: right.origin.artifact, status: right.report.status },
        artifactChanged: left.origin.sha256 !== right.origin.sha256,
        comparable: reasons.length === 0,
        reasons,
    };
    if (reasons.length) return { ...context, result: null };
    const start = left.report.observations;
    const end = right.report.observations;
    const stage = firstStageDifference(left.report, right.report);
    const content = firstDataChange(start, end);
    const terminal = !same(terminalKey(left.report.terminal), terminalKey(right.report.terminal));
    const publicationChanged = !same(left.report.afterPublication, right.report.afterPublication);
    const memoryChanged = !same(left.report.changes, right.report.changes);
    const samplingComplete = left.report.sampling.complete && right.report.sampling.complete;
    const fullEvidence = left.report.qualified && right.report.qualified && samplingComplete;
    const locationChanged = stageSamples(start, end).some((item) =>
        item.left && item.right && !same(item.left, item.right));
    const unobserved = [
        ...unsampledStages(left.report, 'left'),
        ...unsampledStages(right.report, 'right'),
    ];
    const statusChanged = left.report.status !== right.report.status;
    const confirmed = stage || content || terminal || publicationChanged || memoryChanged;
    // A status written as incomplete only because a stage fell outside the
    // sampling budget is not a behavioural difference between the two runs.
    const onlyUnsampled = !confirmed && unobserved.length > 0;
    return {
        ...context,
        result: {
            status: confirmed ? 'diverged'
                : unobserved.length ? 'insufficient-evidence'
                    : fullEvidence ? 'equivalent-observations' : 'insufficient-evidence',
            fullEvidence,
            confirmableDifference: Boolean(confirmed),
            onlyUnsampled: Boolean(onlyUnsampled),
            statusChanged,
            stageDifference: stage,
            firstBytesDifference: content,
            terminalChanged: terminal,
            publicationChanged,
            memoryChanged,
            locationChanged,
            unobservedStages: unobserved,
            samplingComplete,
            sampling: { left: left.report.sampling, right: right.report.sampling },
            sharedStageSites: stageSamples(start, end),
        },
    };
}
