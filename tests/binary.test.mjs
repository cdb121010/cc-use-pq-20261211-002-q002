
import test from 'node:test';
import assert from 'node:assert/strict';
import { Reader } from '../src/binary/reader.mjs';
import { inspectWasm, describeFrame, wasmFrames } from '../src/binary/wasm.mjs';
import { disassemble, frameChain, instructionWindow } from '../src/binary/instructions.mjs';
import { catalog, execute, localArtifact } from '../src/lab/run.mjs';
import { standard, bright } from './support.mjs';

test('reader consumes u32 up to its largest legal value and preserves later bytes', () => {
    const cursor = new Reader(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f, 0x01]));
    assert.equal(cursor.u32(), 4294967295);
    assert.equal(cursor.rest, 1);
    assert.equal(cursor.byte(), 1);
    cursor.close('test');
});

test('out-of-scope read fails at its bounded sub-section even with bytes in the parent', () => {
    const primary = new Reader(Buffer.from('0301ff0008', 'hex'));
    assert.equal(primary.byte(), 3);
    const sub = primary.fork(2);
    assert.equal(sub.pos, 1);
    assert.equal(sub.byte(), 1);
    assert.throws(() => sub.close('测试段'), { code: 'invalid-wasm' });
    assert.throws(() => sub.take(2), { code: 'invalid-wasm' });
    assert.equal(primary.u32(), 0);
    assert.equal(primary.u32(), 8);
    assert.equal(primary.rest, 0);
});

test('u32 overflow and a truncated continuation fail independently', () => {
    const overflow = new Reader(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x10]));
    assert.throws(() => overflow.u32(), { code: 'invalid-wasm' });
    const unfinished = new Reader(Buffer.from([0x81, 0x80]));
    assert.throws(() => unfinished.u32(), { code: 'invalid-wasm' });
    assert.equal(unfinished.rest, 0);
});

test('real modules expose disjoint instruction ranges including unsigned offsets', () => {
    const programs = catalog();
    assert.equal(programs.length, 10);
    assert.equal(new Set(programs.map((module) => module.sha256)).size, programs.length);
    for (const module of programs) {
        assert.equal(module.entry, 1);
        assert.equal(module.functions.length, 3);
        let last = 0;
        for (const body of module.functions) {
            assert.ok(last < body.bodyStart);
            assert.ok(body.bodyStart < body.instructionStart);
            assert.equal(body.instructions[0].offset, body.instructionStart);
            assert.equal(body.instructions.at(-1).offset, body.end - 1);
            assert.equal(body.instructions.at(-1).name, 'end');
            assert.equal(describeFrame(body.index, body.instructionStart, module).relative, 0);
            assert.equal(describeFrame(body.index, body.end, module).verified, false);
            last = body.end;
        }
    }
});

test('a pointer into a LEB operand never passes as an instruction', () => {
    const module = inspectWasm(localArtifact('reference'));
    const selected = module.functions[2];
    const item = selected.instructions.find((step) => step.name === 'i32.const' && step.length >= 4);
    assert.ok(item);
    assert.equal(describeFrame(selected.index, item.offset, module).verified, true);
    assert.equal(describeFrame(selected.index, item.offset + 1, module).verified, false);
    assert.equal(describeFrame(1, item.offset, module).verified, false);
    const excerpt = instructionWindow(selected.instructions, item.offset, 1);
    assert.equal(excerpt.length, 3);
    assert.deepEqual(excerpt.find((step) => step.current), { ...item, current: true });
});

test('labels change recognition without treating display names as module identity', () => {
    const named = inspectWasm(localArtifact('reference'));
    const shifted = inspectWasm(localArtifact('shifted'));
    assert.equal(named.functions[2].name, 'install_result');
    assert.equal(shifted.functions[2].name, null);
    assert.notEqual(named.sha256, shifted.sha256);
    assert.notEqual(named.functions[2].instructionStart, shifted.functions[2].instructionStart);
    assert.equal(shifted.functions[2].instructions.some((step) =>
        step.name === 'i32.const' && step.argument === 1396916558), true);
});

test('binary checks reject wrong containers and disallowed section sequences', () => {
    const bytes = localArtifact('reference');
    assert.throws(() => inspectWasm(bytes.subarray(0, 9)), { code: 'invalid-wasm' });
    const badMagic = Buffer.from(bytes);
    badMagic[1] ^= 0x01;
    assert.throws(() => inspectWasm(badMagic), { code: 'invalid-wasm' });
    const duplicate = Buffer.concat([bytes, Buffer.from([1, 1, 0])]);
    assert.throws(() => inspectWasm(duplicate), { code: 'invalid-wasm' });
    const startSection = Buffer.concat([bytes.subarray(0, 8), Buffer.from([8, 1, 0]), bytes.subarray(8)]);
    assert.throws(() => inspectWasm(startSection), { code: 'invalid-wasm' });
    assert.throws(() => localArtifact('../unknown.wasm'), { code: 'unknown-artifact' });
});

test('disassembly checks branch owner, local cap and supported instructions', () => {
    const scanner = inspectWasm(localArtifact('reference')).functions[1];
    const loop = scanner.instructions.find((a) => a.name === 'loop');
    const backward = scanner.instructions.find((a) => a.name === 'br');
    assert.equal(backward.owner, loop.offset);
    const range = { index: 7, instructionStart: 0, end: 3, localGroups: [] };
    assert.throws(() => disassemble(Buffer.from([0x20, 1, 0x0b]), range,
        { parameters: 1, functionCount: 2 }), { code: 'invalid-wasm' });
    assert.throws(() => disassemble(Buffer.from([0x0c, 1, 0x0b]), range,
        { parameters: 1, functionCount: 2 }), { code: 'invalid-wasm' });
    assert.throws(() => disassemble(Buffer.from([0xfc, 0, 0x0b]), range,
        { parameters: 1, functionCount: 2 }), { code: 'unsupported-wasm' });
});

test('stack decoding maps live nested callbacks and protects the outer-call relation', async () => {
    const run = await execute({ artifact: 'reference', scenario: standard });
    const module = inspectWasm(localArtifact('reference'));
    const published = run.report.observations.at(-1);
    const { frames } = published;
    assert.equal(published.mark, 'published');
    assert.deepEqual(frames.map((frame) => frame.functionIndex), [3, 1]);
    assert.equal(frames[0].instruction.argument, 0);
    assert.equal(frames[1].instruction.argument, 3);
    assert.equal(frameChain(frames, module, 0), null);
    assert.equal(frameChain(frames.slice(0, 1), module, 0), 'wrong-entry-frame');
    const prepared = run.report.observations[1].frames[0];
    assert.equal(frameChain([frames[0], prepared], module, 0), 'unproven-call-boundary');
    const warps = wasmFrames('at (wasm://local:wasm-function[1]:0x64)\nat fake ignored');
    assert.deepEqual(warps, [{ functionIndex: 1, offset: 100 }]);
});

test('actual traps resolve to the located instruction within their own build', async () => {
    const one = await execute({ artifact: 'interrupted', scenario: bright });
    const two = await execute({ artifact: 'early', scenario: bright });
    for (const run of [one, two]) {
        assert.equal(run.report.terminal.kind, 'trap');
        const frame = run.report.terminal.frames[0];
        assert.equal(frame.verified, true);
        assert.equal(frame.instruction.name, 'unreachable');
        assert.equal(frame.functionIndex, 1);
        assert.equal(run.report.terminal.attributionIssue, null);
    }
    assert.notEqual(one.report.terminal.frames[0].offset, two.report.terminal.frames[0].offset);
    assert.equal(one.report.status, 'trapped');
    assert.equal(two.report.status, 'unsafe-publication');
});

