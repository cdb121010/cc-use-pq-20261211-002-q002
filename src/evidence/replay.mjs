
import { localArtifact, execute } from '../lab/run.mjs';
import { verifyBundle, summarize } from './bundle.mjs';
import { compareBundles } from './compare.mjs';
import { digestBytes, same } from './canonical.mjs';
import { insist } from '../protocol.mjs';

export async function replayBundle(value, { timeoutMs } = {}) {
    const { bundle: stored } = verifyBundle(value);
    const available = localArtifact(stored.origin.artifact);
    insist(digestBytes(available) === stored.origin.sha256, 'artifact-changed',
        '当前台架构件与归档原件不同，无法代替该原件运行。');
    const runtime = {
        node: process.versions.node,
        v8: process.versions.v8,
        architecture: process.arch,
    };
    insist(same(runtime, stored.runtime), 'runtime-changed', '当前运行时与归档所用版本不一致。');
    const sampleBudget = stored.capture.sampleBudget?.limit;
    const rerun = await execute({ artifact: stored.origin.artifact, scenario: stored.input, timeoutMs, sampleBudget });
    return {
        exact: rerun.id === stored.id,
        stored: summarize(stored),
        rerun: summarize(rerun),
        comparison: compareBundles(stored, rerun),
    };
}

