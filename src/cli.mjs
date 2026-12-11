
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { EvidenceStore } from './archive/store.mjs';
import { actualOptions, selectors } from './evidence/query.mjs';
import { loadCase } from './lab/case.mjs';
import { execute, catalog } from './lab/run.mjs';
import { sweep } from './lab/sweep.mjs';
import { summarize } from './evidence/bundle.mjs';
import { compareBundles } from './evidence/compare.mjs';
import { replayBundle } from './evidence/replay.mjs';
import { EvidenceError, insist } from './protocol.mjs';

const usage = `标本成像台架物证
  node src/cli.mjs catalog
  node src/cli.mjs run --store DIR --artifact NAME --case FILE [--timeout-ms N] [--sample-budget N] [--metrics]
  node src/cli.mjs sweep --store DIR --artifact NAME --case FILE --radius N [--timeout-ms N]
  node src/cli.mjs verify --store DIR ID
  node src/cli.mjs inspect --store DIR ID [--stage N | --function N | --region ZONE]
  node src/cli.mjs compare --store DIR LEFT RIGHT
  node src/cli.mjs replay --store DIR ID [--timeout-ms N]
  node src/cli.mjs list --store DIR [--after ID] [--limit N]`;

const commands = Object.freeze({
    catalog: { args: 0, options: [] },
    run: {
        args: 0,
        options: ['store', 'artifact', 'case', 'timeout-ms', 'sample-budget', 'stage-budget',
            'mark-budget', 'metrics'],
        required: ['store', 'artifact', 'case'],
    },
    sweep: {
        args: 0,
        options: ['store', 'artifact', 'case', 'radius', 'timeout-ms', 'sample-budget',
            'stage-budget', 'mark-budget'],
        required: ['store', 'artifact', 'case', 'radius'],
    },
    verify: { args: 1, options: ['store'], required: ['store'] },
    inspect: { args: 1, options: ['store', 'stage', 'function', 'region'], required: ['store'] },
    compare: { args: 2, options: ['store'], required: ['store'] },
    replay: { args: 1, options: ['store', 'timeout-ms'], required: ['store'] },
    list: { args: 0, options: ['store', 'after', 'limit'], required: ['store'] },
});

function optionsFor(verb, rest) {
    insist(Object.hasOwn(commands, verb), 'usage', '未知命令。', { verb });
    const command = commands[verb];
    const options = Object.fromEntries(command.options.map((key) =>
        [key, { type: key === 'metrics' ? 'boolean' : 'string' }]));
    let parsed;
    try {
        parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true, tokens: true });
    } catch (error) {
        throw new EvidenceError('usage', error.message);
    }
    insist(parsed.positionals.length === command.args, 'usage', '指令所需的证物编号数量不符。');
    const seen = new Set();
    for (const token of parsed.tokens) {
        if (token.kind === 'option') {
            insist(!seen.has(token.name), 'usage', '参数不能重复。', { name: token.name });
            seen.add(token.name);
        }
    }
    for (const key of command.required ?? []) {
        insist(typeof parsed.values[key] === 'string' && parsed.values[key].length > 0,
            'usage', '指令需要 --' + key + '。');
    }
    return parsed;
}

async function handle(verb, values, args) {
    if (verb === 'catalog') return catalog();
    const store = new EvidenceStore(values.store);
    if (verb === 'sweep') {
        const scenario = await loadCase(values.case);
        return sweep({ artifact: values.artifact, scenario, store, ...actualOptions(values) });
    }
    if (verb === 'run') {
        const scenario = await loadCase(values.case);
        const input = { artifact: values.artifact, scenario, ...actualOptions(values) };
        const start = performance.now();
        const bundle = await execute(input);
        const receipt = await store.put(bundle);
        const output = { reused: receipt.reused, ...summarize(bundle) };
        if (values.metrics) {
            output.metrics = {
                elapsedMs: Math.ceil(performance.now() - start),
                processPeakKiB: process.resourceUsage().maxRSS,
                observationCount: bundle.capture.events.length,
                persistedBytes: Buffer.byteLength(JSON.stringify(receipt.bundle)),
            };
        }
        return output;
    }
    if (verb === 'list') return store.inventory(actualOptions(values));
    const source = await store.read(args[0]);
    if (verb === 'verify') {
        return { verified: true, ...summarize(source.bundle) };
    }
    if (verb === 'inspect') return selectors(source, values);
    if (verb === 'compare') {
        const other = await store.read(args[1]);
        return compareBundles(source.bundle, other.bundle);
    }
    return replayBundle(source.bundle, actualOptions(values));
}

async function main(argv) {
    const [verb, ...rest] = argv;
    if (verb === '--help' || verb === '-h') {
        process.stdout.write(usage + '\n');
        return;
    }
    const { values, positionals } = optionsFor(verb, rest);
    const result = await handle(verb, values, positionals);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try {
    await main(process.argv.slice(2));
} catch (error) {
    const result = {
        error: error instanceof EvidenceError ? error.code : 'io-error',
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
    };
    process.stderr.write(JSON.stringify(result) + '\n');
    process.exitCode = error.code === 'usage' || error.code === 'invalid-input' ? 2 : 1;
}



