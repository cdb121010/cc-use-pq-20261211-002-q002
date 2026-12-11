
import { same } from './canonical.mjs';
import { verifyBundle } from './bundle.mjs';

function firstDifference(left, right, key) {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (!a || !b || a[key] !== b[key]) {
            return { ordinal: index + 1, left: a?.[key] ?? null, right: b?.[key] ?? null };
        }
    }
    return null;
}

function firstDataChange(left, right) {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (a.mark !== b.mark) break;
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
        result.push({ ordinal: index + 1, mark: a.mark, left: site(a), right: site(b) });
    }
    return result;
}

function terminalKey(terminal) {
    return terminal.kind === 'returned'
        ? { kind: terminal.kind, value: terminal.value }
        : { kind: terminal.kind, reason: terminal.reason };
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
    const stage = firstDifference(start, end, 'mark');
    const content = firstDataChange(start, end);
    const terminal = !same(terminalKey(left.report.terminal), terminalKey(right.report.terminal));
    const publicationChanged = !same(left.report.afterPublication, right.report.afterPublication);
    const memoryChanged = !same(left.report.changes, right.report.changes);
    const fullEvidence = left.report.qualified && right.report.qualified;
    const locationChanged = stageSamples(start, end).some((item) => !same(item.left, item.right));
    return {
        ...context,
        result: {
            status: stage || content || terminal || publicationChanged || memoryChanged || left.report.status !== right.report.status
                ? 'diverged' : fullEvidence ? 'equivalent-observations' : 'insufficient-evidence',
            fullEvidence,
            stageDifference: stage,
            firstBytesDifference: content,
            terminalChanged: terminal,
            publicationChanged,
            memoryChanged,
            locationChanged,
            sharedStageSites: stageSamples(start, end),
        },
    };
}

