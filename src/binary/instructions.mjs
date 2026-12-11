
import { Reader } from './reader.mjs';
import { insist, integer } from '../protocol.mjs';

const plainOpcodes = new Map([
    [0x00, 'unreachable'], [0x01, 'nop'], [0x0f, 'return'],
    [0x1a, 'drop'], [0x1b, 'select'],
    [0x45, 'i32.eqz'], [0x46, 'i32.eq'], [0x47, 'i32.ne'],
    [0x48, 'i32.lt_s'], [0x49, 'i32.lt_u'], [0x4a, 'i32.gt_s'], [0x4b, 'i32.gt_u'],
    [0x4c, 'i32.le_s'], [0x4d, 'i32.le_u'], [0x4e, 'i32.ge_s'], [0x4f, 'i32.ge_u'],
    [0x6a, 'i32.add'], [0x6b, 'i32.sub'], [0x6c, 'i32.mul'],
    [0x6d, 'i32.div_s'], [0x6e, 'i32.div_u'], [0x6f, 'i32.rem_s'], [0x70, 'i32.rem_u'],
    [0x71, 'i32.and'], [0x72, 'i32.or'], [0x73, 'i32.xor'],
    [0x74, 'i32.shl'], [0x75, 'i32.shr_s'], [0x76, 'i32.shr_u'],
]);

const blockOpcodes = new Map([[0x02, 'block'], [0x03, 'loop'], [0x04, 'if']]);
const branches = new Map([[0x0c, 'br'], [0x0d, 'br_if']]);
const localOpcodes = new Map([[0x20, 'local.get'], [0x21, 'local.set'], [0x22, 'local.tee']]);
const memoryOpcodes = new Map([
    [0x28, ['i32.load', 2]], [0x2c, ['i32.load8_s', 0]], [0x2d, ['i32.load8_u', 0]],
    [0x2e, ['i32.load16_s', 1]], [0x2f, ['i32.load16_u', 1]], [0x36, ['i32.store', 2]],
    [0x3a, ['i32.store8', 0]], [0x3b, ['i32.store16', 1]],
]);

function signed32(reader) {
    let bits = 0n;
    for (let index = 0; index < 5; index++) {
        const byte = reader.byte();
        const shift = BigInt(index * 7);
        bits |= BigInt(byte & 0x7f) << shift;
        if (byte < 0x80) {
            if (byte & 0x40) bits -= 1n << (shift + 7n);
            insist(bits >= -(2n ** 31n) && bits < 2n ** 31n, 'invalid-wasm', 'i32 常量超出范围。');
            return Number(bits);
        }
    }
    insist(false, 'invalid-wasm', 'i32 常量缺少终止字节。');
}

function structureStep(opcode, reader, state, offset) {
    if (blockOpcodes.has(opcode)) {
        const name = blockOpcodes.get(opcode);
        const blockType = reader.byte();
        insist(blockType === 0x40 || blockType === 0x7f, 'unsupported-wasm',
            '台架仅解读无值或 i32 结果块。', { offset });
        integer(state.blocks.length, 1, 64, '控制结构深度', 'invalid-wasm');
        state.blocks.push({ name, offset, alternate: false });
        return { name, argument: blockType === 0x40 ? 'void' : 'i32' };
    }
    if (opcode === 0x05) {
        const block = state.blocks.at(-1);
        insist(block?.name === 'if' && !block.alternate, 'invalid-wasm', 'else 没有唯一对应的 if。', { offset });
        block.alternate = true;
        return { name: 'else', owner: block.offset };
    }
    if (opcode === 0x0b) {
        const block = state.blocks.pop();
        insist(block, 'invalid-wasm', '不存在相应的控制块。', { offset });
        insist(state.blocks.length > 0 || reader.rest === 0, 'invalid-wasm', '函数结束后仍有数据。', { offset });
        return { name: 'end', owner: block.offset };
    }
    const name = branches.get(opcode);
    if (name) {
        const depth = integer(reader.u32(), 0, state.blocks.length - 1, '分支深度', 'invalid-wasm');
        const target = state.blocks.at(-1 - depth);
        return { name, argument: depth, owner: target.offset };
    }
}

function operandStep(opcode, reader, state, offset) {
    if (opcode === 0x10) {
        const callee = integer(reader.u32(), 0, state.functionCount - 1, '被调用函数', 'invalid-wasm');
        return { name: 'call', argument: callee };
    }
    if (localOpcodes.has(opcode)) {
        const slot = integer(reader.u32(), 0, state.localCount - 1, '局部变量索引', 'invalid-wasm');
        return { name: localOpcodes.get(opcode), argument: slot };
    }
    if (memoryOpcodes.has(opcode)) {
        const [name, maximumAlign] = memoryOpcodes.get(opcode);
        const align = integer(reader.u32(), 0, maximumAlign, '内存指令对齐', 'invalid-wasm');
        const displacement = reader.u32();
        return { name, align, displacement };
    }
    if (opcode === 0x41) return { name: 'i32.const', argument: signed32(reader) };
    const name = plainOpcodes.get(opcode);
    insist(name, 'unsupported-wasm', '台架反汇编不识别这条指令。', { opcode, offset });
    return { name };
}

const structurals = new Set([0x02, 0x03, 0x04, 0x05, 0x0b, 0x0c, 0x0d]);

export function disassemble(bytes, range, contract) {
    const { index, instructionStart, end, localGroups } = range;
    const reader = new Reader(bytes, instructionStart, end);
    const addedLocals = localGroups.reduce((total, item) => total + item.copies, 0);
    const state = {
        localCount: contract.parameters + addedLocals,
        functionCount: contract.functionCount,
        blocks: [{ name: 'function', offset: instructionStart, alternate: false }],
    };
    const output = [];
    while (reader.rest) {
        const offset = reader.pos;
        const opcode = reader.byte();
        const detail = structurals.has(opcode)
            ? structureStep(opcode, reader, state, offset)
            : operandStep(opcode, reader, state, offset);
        output.push({
            offset,
            length: reader.pos - offset,
            opcode,
            ...detail,
        });
    }
    insist(state.blocks.length === 0, 'invalid-wasm', '函数结束时仍有未闭合的控制块。', { index });
    return output;
}

export function frameChain(frames, module, expected = null) {
    if (!frames.length) return 'no-runtime-frame';
    if (!frames.every((frame) => frame.verified)) return 'non-instruction-coordinate';
    if (frames.at(-1).functionIndex !== module.entry) return 'wrong-entry-frame';
    if (expected !== null && (frames[0].instruction.name !== 'call' || frames[0].instruction.argument !== expected)) {
        return 'wrong-observer-call';
    }
    for (let index = 1; index < frames.length; index++) {
        const { name, argument } = frames[index].instruction;
        if (name !== 'call' || argument !== frames[index - 1].functionIndex) {
            return 'unproven-call-boundary';
        }
    }
    return null;
}

export function instructionWindow(instructions, offset, radius = 2) {
    const index = instructions.findIndex((entry) => entry.offset === offset);
    if (index < 0) return [];
    return instructions.slice(Math.max(index - radius, 0), index + radius + 1)
        .map((entry) => ({ ...entry, current: entry.offset === offset }));
}

