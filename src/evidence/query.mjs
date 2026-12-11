
import { Buffer } from 'node:buffer';
import { insist, memory, integer, maxSampleBudget, maxMarks } from '../protocol.mjs';
import { summarize } from './bundle.mjs';
import { instructionWindow } from '../binary/instructions.mjs';

function parseNumber(value, name, min, max) {
    insist(typeof value === 'string' && /^(?:0|[1-9]\d{0,9})$/u.test(value), 'usage',
        name + ' 须为十进制整数。');
    return integer(Number(value), min, max, name, 'usage');
}

export function actualOptions(values) {
    const options = {};
    if (values['timeout-ms'] !== undefined) {
        options.timeoutMs = parseNumber(values['timeout-ms'], '超时', 100, 5000);
    }
    const budget = values['sample-budget'] ?? values['stage-budget'] ?? values['mark-budget'];
    if (budget !== undefined) {
        options.sampleBudget = parseNumber(budget, '阶段记录预算', 1, maxSampleBudget);
    }
    if (values.radius !== undefined) options.radius = parseNumber(values.radius, '扫描半径', 1, 4);
    if (values.limit !== undefined) options.limit = parseNumber(values.limit, '每页条数', 1, 50);
    if (values.after !== undefined) options.after = values.after;
    return options;
}

function stageDetails(source, stringIndex) {
    const { report, origin } = source.bundle;
    const choice = parseNumber(stringIndex, '阶段序号', 1, maxMarks);
    const event = report.observations.find((item) => item.ordinal === choice);
    insist(event, 'not-found', '找不到相应阶段。', { choice });
    const bytes = Buffer.from(origin.wasm, 'base64');
    const sites = event.frames.map((site) => {
        if (!site.verified) return { site, nearby: null, instructions: [] };
        const range = source.module.functions.find((item) => item.index === site.functionIndex);
        const low = Math.max(range.instructionStart, site.offset - 4);
        const high = Math.min(range.end, site.offset + 5);
        return {
            site,
            nearby: { fileOffset: low, hex: bytes.subarray(low, high).toString('hex') },
            instructions: instructionWindow(range.instructions, site.offset),
        };
    });
    // Without a sample there are no observed bytes to show, but the reported
    // site is still real and locatable.  Never substitute region memory for
    // what was never actually sampled.
    return { id: source.bundle.id, event, sites, sampled: event.sampled };
}

function functionDetails(source, stringIndex) {
    const index = parseNumber(stringIndex, '函数索引', 1, 64);
    const selected = source.module.functions.find((entry) => entry.index === index);
    insist(selected, 'not-found', '该程序没有相应的本地函数。', { index });
    const observations = source.bundle.report.observations
        .filter((point) => point.frames.some((site) => site.functionIndex === index && site.verified))
        .map(({ ordinal, mark }) => ({ ordinal, mark }));
    const terminal = source.bundle.report.terminal.frames?.filter((site) =>
        site.functionIndex === index && site.verified) ?? [];
    return { id: source.bundle.id, origin: source.bundle.origin.sha256, function: selected, observations, terminal };
}

function regionDetails({ bundle }, region) {
    insist(Object.hasOwn(memory, region), 'usage', '未知的内存区域。', { regions: Object.keys(memory) });
    return {
        id: bundle.id,
        zone: region,
        address: memory[region].address,
        before: bundle.capture.before[region],
        after: bundle.capture.after[region],
        changes: bundle.report.changes[region],
        seenAt: bundle.report.observations.filter((entry) =>
            entry.region === region).map(({ ordinal, mark }) => ({ ordinal, mark })),
    };
}

export function selectors(source, values) {
    const choices = [values.stage, values.function, values.region].filter((item) => item !== undefined);
    insist(choices.length <= 1, 'usage', '一次查询只能选择一个细查视图。');
    if (values.stage !== undefined) return stageDetails(source, values.stage);
    if (values.function !== undefined) return functionDetails(source, values.function);
    if (values.region !== undefined) return regionDetails(source, values.region);
    const { bundle, module } = source;
    return { summary: summarize(bundle), report: bundle.report, module };
}



