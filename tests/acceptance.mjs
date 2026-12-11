
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli } from './support.mjs';

const matrix = {
    cold: ['reference', 'normal', 'published'],
    trap: ['interrupted', 'bright', 'trapped'],
    ready: ['reference', 'bright', 'declined'],
    leaked: ['early', 'bright', 'unsafe-publication'],
    quiet: ['quiet', 'normal', 'incomplete'],
    shifted: ['shifted', 'normal', 'published'],
    altered: ['inaccurate', 'normal', 'incomplete'],
    overflow: ['overfull', 'normal', 'incomplete'],
    progress: ['verbose', 'normal', 'published'],
    'progress-trap': ['verbose-trap', 'normal', 'trapped'],
};

function must(...command) {
    const { status, data, error } = cli(...command);
    assert.equal(status, 0, JSON.stringify(error));
    return data;
}

function observe(directory, choice, ...extra) {
    const [artifact, input, expected] = matrix[choice];
    const attempt = must('run', '--store', directory, '--artifact', artifact,
        '--case', 'fixtures/' + input + '.json', '--metrics', ...extra);
    const observer = must('inspect', '--store', directory, attempt.id);
    const recheck = must('verify', '--store', directory, attempt.id);
    assert.equal(attempt.status, expected);
    assert.ok(attempt.metrics.processPeakKiB < 128 * 1024, '采集进程 RSS 超过 128 MiB');
    assert.ok(attempt.metrics.persistedBytes < 64 * 1024, '单次台架证物超出 64 KiB');
    assert.equal(recheck.verified, true);
    assert.equal(recheck.status, expected);
    assert.equal(attempt.sha256, observer.module.sha256);
    assert.equal(observer.report.observations[0].locationVerified, true);
    const after = must('inspect', '--store', directory, attempt.id, '--region', 'published');
    const record = {
        choice,
        id: attempt.id,
        artifactDigest: attempt.sha256,
        status: attempt.status,
        terminal: attempt.terminal.kind,
        terminalCause: attempt.terminal.reason ?? attempt.terminal.value,
        terminalAt: attempt.terminal.frames?.[0]?.offset ?? null,
        stages: attempt.order,
        sampling: attempt.sampling,
        firstAt: observer.report.observations[0].frames[0].offset,
        observations: observer.report.observations.length,
        peakKiB: attempt.metrics.processPeakKiB,
        persistedBytes: attempt.metrics.persistedBytes,
        publishedBytes: after.after,
        qualified: attempt.qualified,
        issues: attempt.issues.map(({ code }) => code),
    };
    console.log('OBSERVED ' + JSON.stringify(record));
    return attempt;
}

function budgeted(directory, choice) {
    const [artifact, input, expected] = matrix[choice];
    const attempt = must('run', '--store', directory, '--artifact', artifact,
        '--case', 'fixtures/' + input + '.json', '--sample-budget', '512', '--metrics');
    assert.equal(attempt.sampling.budget, 512);
    assert.ok(attempt.sampling.used <= 512);
    assert.ok(attempt.sampling.gaps.length > 0 || attempt.sampling.omitted > 0);
    assert.equal(attempt.terminal.kind, expected === 'trapped' ? 'trap' : 'returned');
    for (const gap of attempt.sampling.gaps) {
        const detail = must('inspect', '--store', directory, attempt.id, '--stage', String(gap.ordinal));
        assert.equal(detail.event.sampled, false);
        assert.equal(detail.event.bytes, null);
        assert.ok(detail.sites.length > 0);
    }
    const sample = attempt.sampling.gaps.length ? attempt.sampling.gaps[0] : null;
    console.log('BUDGETED ' + JSON.stringify({
        choice,
        id: attempt.id,
        status: attempt.status,
        terminal: attempt.terminal.kind,
        used: attempt.sampling.used,
        gaps: attempt.sampling.gaps.length,
        firstGap: sample?.mark ?? null,
        persistedBytes: attempt.metrics.persistedBytes,
    }));
    return attempt;
}

const directory = await mkdtemp(join(tmpdir(), 'specimen-accept-'));
try {
    const selection = process.argv[2];
    if (selection === 'deadline') {
        const blocked = cli('run', '--store', directory, '--artifact', 'stalled',
            '--case', 'fixtures/normal.json', '--timeout-ms', '160');
        assert.equal(blocked.status, 1);
        assert.equal(blocked.error.error, 'execution-timeout');
        console.log('OBSERVED ' + JSON.stringify({ choice: selection, status: blocked.error.error,
            sealed: false, next: observe(directory, 'cold').status }));
    } else if (selection === 'budget') {
        const rich = observe(directory, 'progress');
        const lean = budgeted(directory, 'progress');
        const trapped = budgeted(directory, 'progress-trap');
        // A tiny budget keeps no sample at all but must still show the return,
        // a locatable trap and every gap.
        const tiny = must('run', '--store', directory, '--artifact', 'verbose',
            '--case', 'fixtures/normal.json', '--sample-budget', '1');
        const tinyTrap = must('run', '--store', directory, '--artifact', 'verbose-trap',
            '--case', 'fixtures/normal.json', '--sample-budget', '1');
        assert.equal(tiny.terminal.value, 1);
        assert.equal(tiny.sampling.used, 0);
        assert.equal(tiny.sampling.gaps.length, tiny.order.length);
        assert.ok(tiny.sampling.gaps.every((gap) => gap.locationVerified));
        assert.equal(tinyTrap.terminal.kind, 'trap');
        assert.equal(tinyTrap.terminal.frames[0].verified, true);
        assert.equal(lean.status, 'incomplete');
        assert.equal(trapped.status, 'trapped');
        const comparison = must('compare', '--store', directory, rich.id, lean.id);
        assert.equal(comparison.result.confirmableDifference, false);
        assert.equal(comparison.result.onlyUnsampled, true);
        assert.equal(comparison.result.fullEvidence, false);
        const failed = must('run', '--store', directory, '--artifact', 'verbose-trap',
            '--case', 'fixtures/normal.json', '--sample-budget', '512');
        const difference = must('compare', '--store', directory, lean.id, failed.id);
        assert.equal(difference.result.confirmableDifference, true);
        console.log('BUDGET-OBSERVED ' + JSON.stringify({
            choice: selection,
            rich: { status: rich.status, used: rich.sampling.used },
            lean: { status: lean.status, used: lean.sampling.used, gaps: lean.sampling.gaps.length },
            trapped: trapped.terminal,
            tiny: { used: tiny.sampling.used, gaps: tiny.sampling.gaps.length,
                terminal: tiny.terminal.value, trap: tinyTrap.terminal.kind },
            compared: comparison.result.status,
            distinguishable: difference.result.status,
        }));
    } else if (selection === 'boundary') {
        const result = must('sweep', '--store', directory, '--artifact', 'reference', '--case',
            'fixtures/normal.json', '--radius', '1');
        const analog = must('sweep', '--store', directory, '--artifact', 'early', '--case',
            'fixtures/normal.json', '--radius', '1');
        assert.equal(result.status, 'observed-crossing');
        assert.equal(analog.status, 'failed-boundary-check');
        console.log('OBSERVED ' + JSON.stringify({ choice: selection,
            reference: result.status, alternative: analog.status,
            threshold: result.boundaries.map(({ firstPublished }) => firstPublished),
            unprovenLimits: analog.uncertain }));
    } else if (selection !== undefined) {
        assert.ok(Object.hasOwn(matrix, selection), '未知验收工况');
        observe(directory, selection);
    } else {
        const old = observe(directory, 'ready');
        const leaked = observe(directory, 'leaked');
        const trap = observe(directory, 'trap');
        const good = observe(directory, 'cold');
        const relocated = observe(directory, 'shifted');
        const gap = observe(directory, 'quiet');
        const bad = observe(directory, 'altered');
        const progress = observe(directory, 'progress');
        const progressTrap = observe(directory, 'progress-trap');
        observe(directory, 'overflow');
        assert.equal(progress.order.filter((mark) => mark === 'prepared').length, 25);
        assert.equal(progressTrap.status, 'trapped');
        const lean = budgeted(directory, 'progress');
        const leanTrap = budgeted(directory, 'progress-trap');
        assert.equal(lean.status, 'incomplete');
        assert.equal(leanTrap.status, 'trapped');
        const differentlySampled = must('compare', '--store', directory, progress.id, lean.id);
        assert.equal(differentlySampled.result.onlyUnsampled, true);
        assert.equal(differentlySampled.result.confirmableDifference, false);
        const realDivergence = must('compare', '--store', directory, lean.id, leanTrap.id);
        assert.equal(realDivergence.result.confirmableDifference, true);
        console.log('BUDGET ' + JSON.stringify({
            lean: lean.status, trapped: leanTrap.status, used: lean.sampling.used,
            gaps: lean.sampling.gaps.length,
            sameRun: differentlySampled.result.status, diverged: realDivergence.result.status,
        }));
        const wrong = must('compare', '--store', directory, old.id, leaked.id);
        const contained = must('compare', '--store', directory, old.id, trap.id);
        const unchanged = must('compare', '--store', directory, good.id, relocated.id);
        const absent = must('compare', '--store', directory, good.id, gap.id);
        const varied = must('compare', '--store', directory, good.id, bad.id);
        assert.equal(wrong.result.publicationChanged, true);
        assert.equal(contained.result.publicationChanged, false);
        assert.equal(unchanged.result.status, 'equivalent-observations');
        assert.equal(unchanged.result.locationChanged, true);
        assert.equal(absent.result.fullEvidence, false);
        assert.equal(varied.result.firstBytesDifference.stage, 'published');
        const verifiedReplay = must('replay', '--store', directory, relocated.id);
        assert.equal(verifiedReplay.exact, true);
        console.log('COMPARISON ' + JSON.stringify({
            unsafe: wrong.result.status, contained: contained.result.status, relocated: unchanged.result.status,
            lacking: absent.result.status, altered: varied.result.status,
        }));
        const blocked = cli('run', '--store', directory, '--artifact', 'stalled',
            '--case', 'fixtures/normal.json', '--timeout-ms', '160');
        assert.equal(blocked.status, 1);
        assert.equal(blocked.error.error, 'execution-timeout');
        console.log('OBSERVED ' + JSON.stringify({ choice: 'deadline', status: blocked.error.error, sealed: false }));
        const sweep = must('sweep', '--store', directory, '--artifact', 'reference',
            '--case', 'fixtures/normal.json', '--radius', '1');
        assert.equal(sweep.status, 'observed-crossing');
        assert.equal(sweep.boundaries[0].firstPublished, 73);
        const analog = must('sweep', '--store', directory, '--artifact', 'early', '--case',
            'fixtures/normal.json', '--radius', '1');
        assert.equal(analog.status, 'failed-boundary-check');
        console.log('OBSERVED ' + JSON.stringify({ choice: 'boundary', reference: sweep.status,
            alternative: analog.status, threshold: [73], unprovenLimits: analog.uncertain }));
    }
    assert.ok(process.resourceUsage().maxRSS < 128 * 1024, '验收驱动 RSS 超过 128 MiB');
} finally {
    await rm(directory, { recursive: true, force: true });
}


