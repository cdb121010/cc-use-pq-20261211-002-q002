
import test from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../src/lab/run.mjs';
import { normalizeCase } from '../src/lab/case.mjs';
import { inspectWasm } from '../src/binary/wasm.mjs';
import { interpret } from '../src/evidence/interpret.mjs';
import { verifyBundle, summarize } from '../src/evidence/bundle.mjs';
import { compareBundles } from '../src/evidence/compare.mjs';
import { digest, base64Bytes, canonical } from '../src/evidence/canonical.mjs';
import { replayBundle } from '../src/evidence/replay.mjs';
import { sweepPlan, sweep, reportSweep } from '../src/lab/sweep.mjs';
import { EvidenceStore } from '../src/archive/store.mjs';
import { bright, standard, temp } from './support.mjs';

function captureOf(bundle, update) {
    const raw = structuredClone(bundle.capture);
    update(raw);
    return interpret({ capture: raw, module: inspectWasm(Buffer.from(bundle.origin.wasm, 'base64')), input: bundle.input });
}

function resign(bundle) {
    const { id, ...content } = bundle;
    return { ...content, id: digest(content) };
}

test('boundary at exact sum publishes, one unit below proves refusal without a published word', async () => {
    const allow = await execute({ artifact: 'reference', scenario: standard });
    const denied = await execute({ artifact: 'reference', scenario: bright });
    assert.equal(allow.report.status, 'published');
    assert.equal(allow.report.published.sum, 73);
    assert.equal(denied.report.status, 'declined');
    assert.equal(denied.report.draft.sum, 73);
    assert.equal(denied.report.published, null);
    assert.equal(denied.report.terminal.value, 0);
    assert.deepEqual(denied.report.changes.published, []);
    assert.deepEqual(denied.report.observations.map((item) => item.mark), ['entered', 'prepared', 'declined']);
    assert.notEqual(allow.inputFingerprint, denied.inputFingerprint);
    assert.equal(allow.capture.after.input, allow.capture.before.input);
});

test('returning success and writing memory cannot substitute for a witnessed preparation', async () => {
    const quiet = await execute({ artifact: 'quiet', scenario: standard });
    const outcome = summarize(quiet);
    assert.equal(outcome.terminal.value, 1);
    assert.equal(quiet.report.afterPublication.sum, 73);
    assert.deepEqual(outcome.order, ['entered', 'published']);
    assert.equal(outcome.status, 'incomplete');
    assert.equal(outcome.qualified, false);
    assert.ok(outcome.issues.some((item) => item.code === 'missing-draft-evidence'));
    assert.equal(quiet.report.published, null);
});

test('a real post-commit mismatch is distinct from a stage gap and not accepted', async () => {
    const changed = await execute({ artifact: 'inaccurate', scenario: standard });
    const stable = await execute({ artifact: 'reference', scenario: standard });
    assert.equal(changed.report.terminal.value, 1);
    assert.equal(changed.report.afterPublication.sum, 74);
    assert.equal(changed.report.status, 'incomplete');
    assert.ok(changed.report.issues.some((item) => item.code === 'decision-differs-from-draft'));
    const result = compareBundles(stable, changed).result;
    assert.equal(result.status, 'diverged');
    assert.equal(result.stageDifference, null);
    assert.equal(result.firstBytesDifference.stage, 'published');
    assert.equal(result.publicationChanged, true);
    assert.equal(result.terminalChanged, false);
});

test('isolated trap and premature publication affect the same trace differently', async () => {
    const denied = await execute({ artifact: 'reference', scenario: bright });
    const early = await execute({ artifact: 'early', scenario: bright });
    const alone = await execute({ artifact: 'interrupted', scenario: bright });
    const unsafe = compareBundles(denied, early);
    const trapped = compareBundles(denied, alone);
    assert.equal(unsafe.comparable, true);
    assert.deepEqual(unsafe.result.stageDifference, { ordinal: 3, left: 'declined', right: 'published' });
    assert.deepEqual(trapped.result.stageDifference, { ordinal: 3, left: 'declined', right: null });
    assert.equal(unsafe.result.publicationChanged, true);
    assert.equal(trapped.result.publicationChanged, false);
    assert.equal(unsafe.result.fullEvidence, false);
    assert.equal(early.report.afterPublication.seal, 1396916558);
    assert.equal(alone.report.afterPublication.seal, 0);
});

test('comparison does not attribute different limits or tool versions to the build', async () => {
    const initial = await execute({ artifact: 'reference', scenario: standard });
    const over = await execute({ artifact: 'reference', scenario: bright });
    const foreign = resign({ ...initial, runtime: { ...initial.runtime, node: '99.1.0' } });
    const changedLimit = compareBundles(initial, over);
    assert.deepEqual(changedLimit.reasons, ['different-input']);
    assert.equal(changedLimit.result, null);
    const changedRuntime = compareBundles(initial, foreign);
    assert.deepEqual(changedRuntime.reasons, ['different-runtime']);
    assert.equal(changedRuntime.result, null);
    await assert.rejects(replayBundle(foreign), { code: 'runtime-changed' });
});

test('shifted layout retains proven results without treating addresses as equivalent', async () => {
    const left = await execute({ artifact: 'reference', scenario: standard });
    const right = await execute({ artifact: 'shifted', scenario: { ...standard, name: 'repeat-tile' } });
    const result = compareBundles(left, right);
    assert.equal(result.artifactChanged, true);
    assert.equal(result.comparable, true);
    assert.equal(result.result.locationChanged, true);
    assert.equal(result.result.status, 'equivalent-observations');
    assert.equal(result.result.fullEvidence, true);
    assert.equal(result.result.sharedStageSites[0].left.functionIndex, 1);
    assert.notEqual(result.result.sharedStageSites[0].left.offset, result.result.sharedStageSites[0].right.offset);
    const repeated = await replayBundle(right);
    assert.equal(repeated.exact, true);
    assert.equal(repeated.stored.id, repeated.rerun.id);
});

test('forgery with updated top digest still fails derived-report check and image integrity', async () => {
    const run = await execute({ artifact: 'reference', scenario: bright });
    const mutated = { ...run, report: { ...run.report, status: 'published' } };
    assert.throws(() => verifyBundle(mutated), { code: 'integrity-error' });
    assert.throws(() => verifyBundle(resign(mutated)), { code: 'derivation-error' });
    const wrongOrigin = resign({ ...run, origin: { ...run.origin, sha256: '0'.repeat(64) } });
    assert.throws(() => verifyBundle(wrongOrigin), { code: 'integrity-error' });
    assert.throws(() => base64Bytes('Ag', 32, '数据'), { code: 'invalid-evidence' });
    assert.throws(() => canonical({ n: -0 }), { code: 'invalid-evidence' });
});

test('malformed capture order, false call frame and post-return mutation stay distinguishable', async () => {
    const baseline = await execute({ artifact: 'reference', scenario: standard });
    assert.throws(() => captureOf(baseline, (raw) => { raw.events[1].ordinal = 1; }),
        { code: 'invalid-evidence' });
    const unproven = captureOf(baseline, (raw) => { raw.events[1].frames[0].offset += 1; });
    assert.equal(unproven.status, 'incomplete');
    assert.ok(unproven.issues.some((item) => item.code === 'unproven-observation-site'));
    const writeAfter = captureOf(baseline, (raw) => {
        raw.after.published = raw.after.published.replace(/^08/u, '09');
    });
    assert.equal(writeAfter.status, 'incomplete');
    assert.ok(writeAfter.issues.some((item) => item.code === 'published-state-mismatch'));
});

test('runner keeps limits for malformed and stuck programs and still accepts the next job', async () => {
    const record = await execute({ artifact: 'overfull', scenario: standard });
    assert.equal(record.capture.events.length, 21);
    assert.equal(record.report.status, 'incomplete');
    assert.ok(record.report.issues.some((item) => item.code === 'unexpected-stage-order'));
    assert.equal(record.report.qualified, false);
    await assert.rejects(execute({ artifact: 'stalled', scenario: standard, timeoutMs: 160 }),
        { code: 'execution-timeout' });
    assert.throws(() => normalizeCase({ ...standard, pixels: [1, 2, 3, 256] }), { code: 'invalid-input' });
    assert.throws(() => normalizeCase({ ...standard, obsolete: true }), { code: 'invalid-input' });
    const next = await execute({ artifact: 'reference', scenario: standard });
    assert.equal(next.report.qualified, true);
});

test('sweep archives actual boundary evidence and refuses to bridge an unqualified window', async (t) => {
    const store = new EvidenceStore(await temp(t));
    const cliff = await sweep({ artifact: 'reference', scenario: standard, radius: 1, store });
    const leaking = await sweep({ artifact: 'early', scenario: standard, radius: 1, store });
    assert.equal(cliff.status, 'observed-crossing');
    const [transition] = cliff.boundaries;
    assert.deepEqual([transition.lastDeclined, transition.firstPublished], [72, 73]);
    const { bundle } = await store.read(transition.evidence[1]);
    assert.equal(bundle.report.published.sum, 73);
    assert.equal(leaking.status, 'failed-boundary-check');
    assert.deepEqual(leaking.uncertain, [{ start: 72, end: 72 }]);
    assert.equal(leaking.unsafe[0].limit, 72);
    assert.deepEqual(leaking.boundaries, []);
});

test('sweep clips both limits and reports open gaps instead of an invented crossing', () => {
    const low = sweepPlan({ ...standard, limit: 1 }, 2);
    const high = sweepPlan({ ...standard, limit: 8160 }, 2);
    assert.deepEqual(low.plan.map((input) => input.limit), [1, 2, 3]);
    assert.deepEqual(high.plan.map((input) => input.limit), [8158, 8159, 8160]);
    const results = reportSweep([
        { id: 'a', limit: 72, qualified: true, status: 'declined', draftSum: 73 },
        { id: 'b', limit: 73, qualified: false, status: 'trapped' },
        { id: 'c', limit: 74, qualified: true, status: 'published', draftSum: 73 },
        { id: 'd', limit: 75, qualified: false, status: 'incomplete' },
    ], 73);
    assert.equal(results.status, 'indeterminate');
    assert.deepEqual(results.uncertain, [{ start: 73, end: 73 }, { start: 75, end: 75 }]);
    assert.deepEqual(results.boundaries, []);
});

test('multiple progress reports still publish under the default full sampling', async () => {
    const run = await execute({ artifact: 'verbose', scenario: standard });
    assert.equal(run.report.status, 'published');
    assert.equal(run.report.terminal.value, 1);
    const marks = run.report.observations.map((point) => point.mark);
    assert.equal(marks.filter((mark) => mark === 'prepared').length, 25);
    assert.deepEqual(marks.slice(-1), ['published']);
    assert.equal(run.report.sampling.complete, true);
    assert.deepEqual(run.report.sampling.gaps, []);
    assert.equal(run.report.sampling.used, 848);
});

test('a small budget records locatable gaps yet lets the real component reach its endpoint', async () => {
    const full = await execute({ artifact: 'verbose', scenario: standard });
    const lean = await execute({ artifact: 'verbose', scenario: standard, sampleBudget: 512 });
    assert.equal(lean.report.terminal.kind, 'returned');
    assert.equal(lean.report.terminal.value, 1);
    assert.deepEqual(lean.capture.after, full.capture.after);
    assert.equal(lean.report.sampling.used <= 512, true);
    assert.equal(lean.report.sampling.budget, 512);
    assert.ok(lean.report.sampling.gaps.length > 0);
    assert.ok(lean.report.sampling.gaps.every((gap) => gap.locationVerified));
    assert.ok(lean.report.sampling.gaps.some((gap) => gap.mark === 'published'));
    for (const event of lean.report.observations) {
        if (!event.sampled) {
            assert.equal(event.bytes, null);
            assert.ok(event.frames.length > 0);
        } else {
            assert.ok(Buffer.from(event.bytes, 'hex').length <= 16);
        }
    }
    // The actual payload kept never exceeds the budget, even though memory
    // and the return value look exactly like a successful run.
    const payload = lean.report.observations.reduce((total, event) =>
        total + (event.sampled ? event.bytes.length : 0), 0);
    assert.ok(payload <= 512);
    assert.equal(lean.report.status, 'incomplete');
    assert.ok(lean.report.issues.some((item) => item.code === 'missing-decision-evidence'));
    assert.ok(lean.report.issues.some((item) => item.code === 'missing-preparation-evidence'));
    assert.equal(lean.report.published, null);
    assert.equal(lean.report.afterPublication.sum, 73);
});

test('a budgeted trap still surfaces the return value, trap site and attributable gaps', async () => {
    const lean = await execute({ artifact: 'verbose-trap', scenario: standard, sampleBudget: 512 });
    assert.equal(lean.report.terminal.kind, 'trap');
    assert.equal(lean.report.terminal.reason, 'unreachable');
    assert.equal(lean.report.terminal.attributionIssue, null);
    assert.ok(lean.report.sampling.gaps.length > 0);
    assert.ok(lean.report.sampling.used <= 512);
    assert.equal(lean.report.qualified, false);
});

test('rich and lean budgets distinguish confirmed differences from merely unsampled stages', async () => {
    const rich = await execute({ artifact: 'verbose', scenario: standard });
    const lean = await execute({ artifact: 'verbose', scenario: standard, sampleBudget: 512 });
    const sameRun = compareBundles(rich, lean);
    assert.equal(sameRun.comparable, true);
    assert.equal(sameRun.result.status, 'insufficient-evidence');
    assert.equal(sameRun.result.confirmableDifference, false);
    assert.equal(sameRun.result.onlyUnsampled, true);
    assert.equal(sameRun.result.fullEvidence, false);
    assert.equal(sameRun.result.stageDifference, null);
    assert.equal(sameRun.result.firstBytesDifference, null);
    assert.equal(sameRun.result.terminalChanged, false);
    assert.equal(sameRun.result.publicationChanged, false);
    assert.ok(sameRun.result.unobservedStages.some((item) => item.side === 'right'));

    const trapped = await execute({ artifact: 'verbose-trap', scenario: standard, sampleBudget: 512 });
    const caught = compareBundles(lean, trapped);
    assert.equal(caught.result.status, 'diverged');
    assert.equal(caught.result.confirmableDifference, true);
    assert.equal(caught.result.onlyUnsampled, false);
    assert.equal(caught.result.terminalChanged, true);
    assert.equal(caught.result.stageDifference.ordinal, 27);
});

test('stage inspection reports a locatable gap without inventing sample bytes', async () => {
    const run = await execute({ artifact: 'verbose', scenario: standard, sampleBudget: 512 });
    const gap = run.report.sampling.gaps.find((item) => item.mark === 'prepared');
    assert.ok(gap);
    const event = run.report.observations[gap.ordinal - 1];
    assert.equal(event.sampled, false);
    assert.equal(event.bytes, null);
    assert.equal(event.locationVerified, true);
});

