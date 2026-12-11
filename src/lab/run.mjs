
import { Worker } from 'node:worker_threads';
import { inspectWasm } from '../binary/wasm.mjs';
import { fixtureBytes, flavorsAvailable } from '../../fixtures/bench.mjs';
import { normalizeCase } from './case.mjs';
import { EvidenceError, insist, integer, maxSampleBudget, defaultSampleBudget } from '../protocol.mjs';
import { buildBundle } from '../evidence/bundle.mjs';

export function catalog() {
    return flavorsAvailable.map((name) => {
        const bytes = fixtureBytes(name);
        return { name, ...inspectWasm(bytes) };
    });
}

export function localArtifact(name) {
    insist(typeof name === 'string' && flavorsAvailable.includes(name), 'unknown-artifact',
        '只接受台架自带的本地构件。', { names: flavorsAvailable });
    return fixtureBytes(name);
}

export function captureRuntime(binary, input, timeoutMs = 1200, sampleBudget = defaultSampleBudget) {
    return new Promise((resolve, reject) => {
        let finished = false;
        const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
            workerData: { binary, input, sampleBudget },
            resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
        });
        const finish = (error, capture) => {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            worker.terminate().catch(() => {});
            if (error) reject(error);
            else resolve(capture);
        };
        const deadline = setTimeout(() => {
            finish(new EvidenceError('execution-timeout', '台架组件超过单轮时间预算。', { timeoutMs }));
        }, timeoutMs);
        worker.once('message', (message) => {
            if (message.error) finish(new EvidenceError(message.error.code, message.error.message));
            else finish(null, message.capture);
        });
        worker.once('error', (error) => finish(new EvidenceError('runtime-failure', error.message)));
        worker.once('exit', (exitCode) =>
            finish(new EvidenceError('runtime-failure', '采集端提前退出。', { exitCode })));
    });
}

export async function execute(options) {
    const { artifact, scenario, timeoutMs = 1200 } = options;
    const sampleBudget = options.sampleBudget ?? options.stageBudget ?? options.markBudget
        ?? options.budget ?? defaultSampleBudget;
    integer(timeoutMs, 100, 5000, '单轮时间预算');
    integer(sampleBudget, 1, maxSampleBudget, '阶段记录预算');
    const input = normalizeCase(scenario);
    const bytes = localArtifact(artifact);
    const module = inspectWasm(bytes);
    const runtime = {
        node: process.versions.node,
        v8: process.versions.v8,
        architecture: process.arch,
    };
    const capture = await captureRuntime(bytes, input, timeoutMs, sampleBudget);
    return buildBundle({ artifact, module, binary: bytes, input, runtime, capture });
}

