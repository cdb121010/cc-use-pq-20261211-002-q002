
import { parentPort, workerData } from 'node:worker_threads';
import {
    memory, marks, maxMarks, maxSampleBudget, defaultSampleBudget, samplePayloadBytes,
    insist, EvidenceError,
} from '../protocol.mjs';
import { wasmFrames } from '../binary/wasm.mjs';

function recordMemory(access) {
    const result = {};
    for (const [name, { address, bytes }] of Object.entries(memory)) {
        result[name] = Buffer.from(new Uint8Array(access.buffer, address, bytes)).toString('hex');
    }
    return result;
}

function initialize(access, input) {
    const { address, bytes } = memory.input;
    const target = new Uint8Array(access.buffer, address, bytes);
    target.fill(0);
    target.set(input.pixels);
}

function recognizeTrap(error) {
    const candidates = [
        ['unreachable', /unreachable/u],
        ['memory-out-of-bounds', /memory access out of bounds/u],
        ['integer-divide-by-zero', /divide by zero/u],
        ['integer-overflow', /unrepresentable|integer overflow/u],
        ['stack-exhausted', /maximum call stack/u],
    ];
    const message = error.message.toLowerCase();
    return candidates.find(([, pattern]) => pattern.test(message))?.[0] ?? 'other-wasm-trap';
}

async function capture({ binary, input, sampleBudget = defaultSampleBudget }) {
    insist(Number.isSafeInteger(sampleBudget) && sampleBudget >= 1 && sampleBudget <= maxSampleBudget,
        'invalid-input', '阶段记录预算超出允许范围。', { min: 1, max: maxSampleBudget });
    let instance;
    const events = [];
    let used = 0;
    let omitted = 0;
    const observe = (tag, address, length) => {
        const point = marks[tag];
        insist(point && instance, 'observer-contract', '组件发出未知阶段或过早观察。');
        const zone = memory[point.region];
        const expectedBytes = point.region === 'input' ? input.pixels.length : zone.bytes;
        insist(address === zone.address && length === expectedBytes, 'observer-contract',
            '阶段读取的区域与台架协议不一致。', { tag, address, length });
        // Once the record vector is full the run still has to reach its real
        // terminal state.  Keep counting the callbacks we can no longer store.
        if (events.length >= maxMarks) {
            omitted++;
            return;
        }
        const frames = wasmFrames(new Error().stack);
        const payload = samplePayloadBytes(length);
        if (used + payload <= sampleBudget) {
            used += payload;
            const bytes = Buffer.from(new Uint8Array(instance.exports.memory.buffer, address, length));
            events.push({
                ordinal: events.length + 1,
                tag,
                address,
                sampled: true,
                bytes: bytes.toString('hex'),
                frames,
            });
        } else {
            // The budget, not the component, decides how much of this stage
            // can be preserved.  Keep a locatable marker so the gap is
            // visible and attributable instead of silently disappearing.
            events.push({
                ordinal: events.length + 1,
                tag,
                address,
                sampled: false,
                frames,
            });
        }
    };
    const linked = await WebAssembly.instantiate(binary, { lab: { observe } });
    instance = linked.instance;
    initialize(instance.exports.memory, input);
    const before = recordMemory(instance.exports.memory);
    let terminal;
    try {
        const value = instance.exports.run(input.pixels.length, input.limit, input.slot);
        terminal = { kind: 'returned', value };
    } catch (error) {
        if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) {
            terminal = { kind: 'trap', reason: recognizeTrap(error), frames: wasmFrames(error.stack) };
        } else if (error instanceof EvidenceError) {
            terminal = { kind: 'interrupted', reason: error.code, frames: wasmFrames(error.stack) };
        } else {
            throw error;
        }
    }
    return {
        before,
        events,
        terminal,
        after: recordMemory(instance.exports.memory),
        sampleBudget: { limit: sampleBudget, used },
        omitted,
    };
}

try {
    parentPort.postMessage({ capture: await capture(workerData) });
} catch (error) {
    parentPort.postMessage({ error: { code: 'runtime-failure', message: error.message } });
}
