
import { describeFrame } from '../binary/wasm.mjs';
import { frameChain } from '../binary/instructions.mjs';
import {
    marks, memory, maxMarks, maxSampleBudget, insist, integer, shape, isHex, outputWord, publishedMagic,
} from '../protocol.mjs';

const regionNames = Object.keys(memory);
const terminalKinds = new Set(['returned', 'trap', 'interrupted']);
const trapReasons = new Set([
    'unreachable', 'memory-out-of-bounds', 'integer-divide-by-zero',
    'integer-overflow', 'stack-exhausted', 'other-wasm-trap',
]);
const interruptions = new Set(['trace-budget', 'observer-contract']);
const order = Object.freeze({
    entered: [null],
    // Progress may be reported more than once while a tile is prepared.
    prepared: ['entered', 'prepared'],
    declined: ['prepared'],
    published: ['prepared'],
});

function checkedFrames(value, module) {
    insist(Array.isArray(value) && value.length <= 12, 'invalid-evidence', '运行帧向量无效。');
    return value.map((item) => {
        shape(item, ['functionIndex', 'offset'], [], 'Wasm 运行帧', 'invalid-evidence');
        const index = integer(item.functionIndex, 0, 100_000, '函数编号', 'invalid-evidence');
        const offset = integer(item.offset, 0, 2 ** 32 - 1, '文件偏移', 'invalid-evidence');
        return describeFrame(index, offset, module);
    });
}

function readSnapshot(snapshot, label) {
    shape(snapshot, regionNames, [], label, 'invalid-evidence');
    for (const zone of regionNames) {
        insist(isHex(snapshot[zone], memory[zone].bytes), 'invalid-evidence',
            label + ' 的区域字节无效。', { zone });
    }
    return snapshot;
}

function readTerminal(value, module) {
    insist(value !== null && typeof value === 'object' && terminalKinds.has(value.kind),
        'invalid-evidence', '未知结束类型。');
    if (value.kind === 'returned') {
        shape(value, ['kind', 'value'], [], '正常返回', 'invalid-evidence');
        return { kind: value.kind, value: integer(value.value, -(2 ** 31), 2 ** 31 - 1, '返回码', 'invalid-evidence') };
    }
    shape(value, ['kind', 'reason', 'frames'], [], '提前终止', 'invalid-evidence');
    const reasons = value.kind === 'trap' ? trapReasons : interruptions;
    insist(reasons.has(value.reason), 'invalid-evidence', '终止原因无效。');
    const frames = checkedFrames(value.frames, module);
    return { kind: value.kind, reason: value.reason, frames, attributionIssue: frameChain(frames, module) };
}

function readObservation(observation, index, module, input) {
    insist(observation !== null && typeof observation === 'object' && !Array.isArray(observation),
        'invalid-evidence', '阶段事件必须是记录对象。');
    const descriptor = marks[observation.tag];
    insist(descriptor && Number.isInteger(observation.tag), 'invalid-evidence', '报告包含未知阶段。');
    const zone = memory[descriptor.region];
    const count = descriptor.region === 'input' ? input.pixels.length : zone.bytes;
    if (observation.sampled === false) {
        shape(observation, ['ordinal', 'tag', 'address', 'sampled', 'frames'], [], '阶段事件', 'invalid-evidence');
        insist(observation.ordinal === index + 1, 'invalid-evidence', '观测序列不是连续提交。');
        insist(observation.address === zone.address, 'invalid-evidence', '阶段读出的区域不一致。');
        const frames = checkedFrames(observation.frames, module);
        const attributionIssue = frameChain(frames, module, 0);
        return {
            ordinal: index + 1,
            mark: descriptor.name,
            region: descriptor.region,
            address: zone.address,
            sampled: false,
            bytes: null,
            frames,
            locationVerified: attributionIssue === null, attributionIssue,
        };
    }
    // A sample marker is either explicit (new captures) or absent, which is
    // how every stage was recorded before budgets existed.
    shape(observation, ['ordinal', 'tag', 'address', 'bytes', 'frames'], ['sampled'],
        '阶段事件', 'invalid-evidence');
    insist(observation.sampled === undefined || observation.sampled === true,
        'invalid-evidence', '阶段采样标记无效。');
    insist(observation.ordinal === index + 1, 'invalid-evidence', '观测序列不是连续提交。');
    insist(observation.address === zone.address && isHex(observation.bytes, count),
        'invalid-evidence', '阶段读出的区域不一致。');
    const frames = checkedFrames(observation.frames, module);
    const attributionIssue = frameChain(frames, module, 0);
    return {
        ordinal: index + 1,
        mark: descriptor.name,
        region: descriptor.region,
        address: zone.address,
        sampled: true,
        bytes: observation.bytes,
        frames,
        locationVerified: attributionIssue === null, attributionIssue,
    };
}

function changedRanges(before, after) {
    const left = Buffer.from(before, 'hex');
    const right = Buffer.from(after, 'hex');
    const ranges = [];
    let start = -1;
    for (let index = 0; index <= left.length; index++) {
        const changed = index !== left.length && left[index] !== right[index];
        if (changed && start === -1) {
            start = index;
        } else if (!changed && start >= 0) {
            ranges.push({
                offset: start,
                before: left.subarray(start, index).toString('hex'),
                after: right.subarray(start, index).toString('hex'),
            });
            start = -1;
        }
    }
    return ranges;
}

function expectedWord(input, seal) {
    return {
        count: input.pixels.length,
        sum: input.pixels.reduce((sum, pixel) => sum + pixel, 0),
        slot: input.slot,
        seal,
    };
}

function matchWord(left, right) {
    return left.count === right.count && left.sum === right.sum && left.slot === right.slot
        && left.seal === right.seal;
}

function initializeJudgment(observations, input, before, after, terminal, omitted) {
    const issues = [];
    let previous = null;
    let prepared;
    let decision;
    const missing = [];
    if (omitted > 0) {
        // The collector hit its safety cap, so at least one reported stage
        // has no stored marker at all.  Its mark is unknown and it cannot be
        // treated as absent from the component's behaviour.
        issues.push({ code: 'unrecorded-stage-evidence', omitted });
    }
    const pixelBytes = Buffer.from(input.pixels).toString('hex');
    const expectedInput = Buffer.alloc(memory.input.bytes);
    expectedInput.set(input.pixels);
    if (before.input !== expectedInput.toString('hex')) issues.push({ code: 'initial-input-mismatch' });
    if (before.input !== after.input) issues.push({ code: 'input-mutated' });
    for (const zone of ['draft', 'published']) {
        if (before[zone] !== '00'.repeat(memory[zone].bytes)) {
            issues.push({ code: 'initial-result-not-empty', zone });
        }
    }
    if (terminal.kind !== 'returned' && terminal.attributionIssue) {
        issues.push({ code: 'unproven-terminal-site' });
    }
    for (const event of observations) {
        const { ordinal, mark, bytes } = event;
        if (!order[mark].includes(previous)) issues.push({ code: 'unexpected-stage-order', ordinal });
        if (!event.sampled) {
            // A known place in the trace, but no content was preserved.  It
            // can neither confirm nor contradict what the component did.
            if (mark === 'declined' || mark === 'published') decision = event;
            missing.push({ ordinal, mark, reason: 'sampling-budget' });
            previous = mark;
            continue;
        }
        if (!event.locationVerified) issues.push({ code: 'unproven-observation-site', ordinal });
        if (mark === 'entered' && bytes !== pixelBytes) {
            issues.push({ code: 'observed-input-mismatch', ordinal });
        }
        if (mark === 'prepared') {
            const word = outputWord(Buffer.from(bytes, 'hex'));
            prepared = word;
            if (!matchWord(word, expectedWord(input, 0))) {
                issues.push({ code: 'draft-content-mismatch', ordinal });
            }
        }
        if (mark === 'declined' || mark === 'published') {
            decision = event;
            const word = outputWord(Buffer.from(bytes, 'hex'));
            const expected = expectedWord(input, mark === 'published' ? publishedMagic : 0);
            if (!matchWord(word, expected)) issues.push({ code: 'decision-content-mismatch', ordinal });
            if (prepared && !matchWord({ ...word, seal: 0 }, prepared)) {
                issues.push({ code: 'decision-differs-from-draft', ordinal });
            }
        }
        previous = mark;
    }
    return { issues, prepared, decision, missing };
}

function classify(input, judgment, terminal, after, publishedChanges) {
    const { issues, decision, prepared } = judgment;
    const finalWord = outputWord(Buffer.from(after.published, 'hex'));
    const sum = expectedWord(input, 0).sum;
    const accepted = sum <= input.limit;
    const altered = publishedChanges.length > 0;
    if (altered && (terminal.kind !== 'returned' || terminal.value !== 1 || !accepted)) {
        issues.push({ code: 'uncommitted-publication' });
        return 'unsafe-publication';
    }
    if (terminal.kind === 'interrupted') {
        issues.push({ code: terminal.reason });
        return 'incomplete';
    }
    if (terminal.kind === 'trap') {
        return issues.length || !prepared ? 'incomplete' : 'trapped';
    }    if (terminal.value !== 0 && terminal.value !== 1) {
        issues.push({ code: 'unknown-return-code' });
    }
    const intended = accepted ? 'published' : 'declined';
    if (terminal.value !== Number(accepted)) issues.push({ code: 'return-conflicts-with-input' });
    if (judgment.missing.some((item) => item.mark === 'prepared')) {
        // A preparation report fell outside the budget.  Memory after the run
        // and a successful return may look identical, but that unseen
        // preparation action must not be accepted as a proven step.
        issues.push({ code: 'missing-preparation-evidence' });
    }
    if (!prepared) issues.push({ code: 'missing-draft-evidence' });
    if (decision?.mark !== intended) {
        issues.push({ code: 'missing-or-contradictory-decision' });
    } else if (!decision.sampled) {
        // The decision was reported at a proven site, but its content fell
        // outside the budget.  Memory and the return value alone may not be
        // used to fill it in.
        issues.push({ code: 'missing-decision-evidence', ordinal: decision.ordinal });
    } else if (intended === 'published') {
        if (decision.bytes !== after.published || !matchWord(finalWord, expectedWord(input, publishedMagic))) {
            issues.push({ code: 'published-state-mismatch' });
        }
    } else if (decision.bytes !== after.draft) {
        issues.push({ code: 'declined-draft-changed' });
    }
    return issues.length ? 'incomplete' : intended;
}

function samplingRecord(capture, observations) {
    const declared = capture.sampleBudget;
    const sampledBytes = observations.reduce((total, event) =>
        total + (event.sampled ? event.bytes.length : 0), 0);
    if (declared === undefined) {
        return { budget: null, used: sampledBytes, omitted: 0, gaps: [] };
    }
    shape(declared, ['limit', 'used'], [], '采样预算', 'invalid-evidence');
    const limit = integer(declared.limit, 1, maxSampleBudget, '采样预算', 'invalid-evidence');
    const used = integer(declared.used, 0, limit, '已用采样预算', 'invalid-evidence');
    insist(used === sampledBytes, 'invalid-evidence', '已用采样预算与阶段样本不一致。',
        { declared: used, sampled: sampledBytes });
    const omitted = capture.omitted === undefined ? 0
        : integer(capture.omitted, 0, 2 ** 31 - 1, '未记录阶段数', 'invalid-evidence');
    return { budget: limit, used, omitted, gaps: [] };
}

export function interpret({ capture, module, input }) {
    shape(capture, ['before', 'after', 'events', 'terminal'], ['sampleBudget', 'omitted'],
        '执行记录', 'invalid-evidence');
    const before = readSnapshot(capture.before, '运行前快照');
    const after = readSnapshot(capture.after, '运行后快照');
    insist(Array.isArray(capture.events) && capture.events.length <= maxMarks,
        'invalid-evidence', '运行阶段超出记录预算。');
    const observations = capture.events.map((event, index) => readObservation(event, index, module, input));
    const sampling = samplingRecord(capture, observations);
    sampling.gaps = observations.filter((event) => !event.sampled)
        .map(({ ordinal, mark, address, frames, locationVerified }) =>
            ({ ordinal, mark, address, frames, locationVerified }));
    const terminal = readTerminal(capture.terminal, module);
    const changes = Object.fromEntries(regionNames.map((zone) =>
        [zone, changedRanges(before[zone], after[zone])]));
    const judgment = initializeJudgment(observations, input, before, after, terminal, sampling.omitted);
    const status = classify(input, judgment, terminal, after, changes.published);
    return {
        status,
        terminal,
        observations,
        issues: judgment.issues,
        missing: judgment.missing,
        sampling: {
            budget: sampling.budget,
            used: sampling.used,
            omitted: sampling.omitted,
            gaps: sampling.gaps,
            complete: sampling.gaps.length === 0 && sampling.omitted === 0,
        },
        changes,
        draft: judgment.prepared ?? null,
        published: status === 'published' ? outputWord(Buffer.from(after.published, 'hex')) : null,
        afterPublication: outputWord(Buffer.from(after.published, 'hex')),
        qualified: status === 'published' || status === 'declined',
    };
}



