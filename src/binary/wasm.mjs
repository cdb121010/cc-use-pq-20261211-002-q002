
import { Reader } from './reader.mjs';
import { disassemble } from './instructions.mjs';
import { maxBinary, insist, integer } from '../protocol.mjs';
import { digestBytes } from '../evidence/canonical.mjs';

const header = Buffer.from('0061736d01000000', 'hex');
const acceptedSections = new Set([1, 2, 3, 5, 7, 10, 11]);
const simpleTypes = new Set([0x7f, 0x7e, 0x7d, 0x7c]);
const maxFunctions = 64;

function readType(reader) {
    insist(reader.byte() === 0x60, 'invalid-wasm', '当前只接受函数类型。');
    const parameters = reader.list((item) => item.byte(), 16);
    const returns = reader.list((item) => item.byte(), 1);
    insist([...parameters, ...returns].every((type) => simpleTypes.has(type)),
        'invalid-wasm', '存在不受支持的值类型。');
    return { parameters, returns };
}

function imports(section) {
    return section.list((item) => {
        const module = item.name();
        const field = item.name();
        insist(item.byte() === 0, 'invalid-wasm', '只允许导入观察函数。');
        return { module, field, type: item.u32() };
    }, 1);
}

function memories(section) {
    return section.list((item) => {
        insist(item.u32() === 1, 'invalid-wasm', '台架内存必须给出最大页数。');
        const min = item.u32();
        const max = item.u32();
        insist(min === 1 && max === 1, 'invalid-wasm', '台架只接受固定的单页内存。');
        return { min, max };
    }, 1);
}

function declarations(section) {
    return section.list((item) => item.u32(), maxFunctions);
}

function exportsOf(section) {
    const pairs = section.list((item) => [item.name(), { kind: item.byte(), index: item.u32() }], 16);
    const result = Object.create(null);
    for (const [key, descriptor] of pairs) {
        insist(!(key in result), 'invalid-wasm', '存在重复导出名。');
        result[key] = descriptor;
    }
    return result;
}

function codeBodies(section) {
    return section.list((item) => {
        const size = item.u32();
        const body = item.fork(size);
        const bodyStart = body.pos;
        const localGroups = body.list((entry) => {
            const copies = integer(entry.u32(), 0, 256, '局部变量组容量', 'invalid-wasm');
            const type = entry.byte();
            insist(simpleTypes.has(type), 'invalid-wasm', '局部变量类型不受支持。');
            return { copies, type };
        }, 64);
        const instructionStart = body.pos;
        insist(body.rest > 0 && body.bytes[body.end - 1] === 0x0b,
            'invalid-wasm', '函数体缺少终止标记。');
        return { bodyStart, instructionStart, end: body.end, localGroups };
    }, maxFunctions);
}

function readNames(custom, names) {
    let previous = -1;
    while (custom.rest) {
        const id = custom.byte();
        insist(id > previous, 'invalid-wasm', '名称段的子段必须有序。');
        previous = id;
        const sub = custom.fork(custom.u32());
        if (id !== 1) continue;
        const entries = sub.list((item) => [item.u32(), item.name()], maxFunctions + 1);
        let lastIndex = -1;
        for (const [index, value] of entries) {
            insist(index > lastIndex && !names.has(index), 'invalid-wasm', '函数名称索引存在歧义。');
            lastIndex = index;
            if (value) names.set(index, value);
        }
        sub.close('函数名称段');
    }
}

const decode = new Map([
    [1, ['types', (section) => section.list(readType, 32)]],
    [2, ['imports', imports]],
    [3, ['declarations', declarations]],
    [5, ['memories', memories]],
    [7, ['exports', exportsOf]],
    [10, ['bodies', codeBodies]],
]);

function checkAbi(table) {
    const { types, declarations: signatures, bodies, exports: exposed, imports: incoming } = table;
    insist(types && signatures && bodies && exposed && incoming && table.memories,
        'invalid-wasm', '缺少台架模块的必要段。');
    insist(signatures.length === bodies.length && signatures.every((index) => index < types.length),
        'invalid-wasm', '函数签名与代码体无法成对关联。');
    insist(table.memories.length === 1 && exposed.memory?.index === 0 && exposed.memory.kind === 2,
        'invalid-wasm', '缺少合法的 memory 导出。');
    insist(incoming.length === 1 && incoming[0].module === 'lab' && incoming[0].field === 'observe',
        'invalid-wasm', '台架只连接 lab.observe。');
    const observe = types[incoming[0].type];
    insist(observe?.parameters.length === 3 && observe.parameters.every((item) => item === 0x7f)
        && observe.returns.length === 0, 'invalid-wasm', '观察函数签名不一致。');
    const run = exposed.run;
    insist(run?.kind === 0 && run.index > 0 && run.index <= signatures.length,
        'invalid-wasm', '缺少本地 run 导出。');
    const entry = types[signatures[run.index - 1]];
    insist(entry.parameters.length === 3 && entry.parameters.every((item) => item === 0x7f)
        && entry.returns.join(',') === '127', 'invalid-wasm', 'run 须接收三个 i32 并返回 i32。');
}

export function inspectWasm(bytes) {
    insist(Buffer.isBuffer(bytes) && bytes.length <= maxBinary && bytes.subarray(0, 8).equals(header),
        'invalid-wasm', '缺少受支持的 Wasm 1.0 文件头或文件超限。');
    const file = new Reader(bytes, 8);
    const table = Object.create(null);
    const names = new Map();
    const sections = [];
    let previous = 0;
    while (file.rest) {
        const at = file.pos;
        const id = file.byte();
        const size = file.u32();
        const section = file.fork(size);
        const payload = section.pos;
        if (id === 0) {
            const name = section.name();
            if (name === 'name') readNames(section, names);
            sections.push({ id, name, at, payload, size });
            continue;
        }
        insist(acceptedSections.has(id) && id > previous, 'invalid-wasm',
            '模块含未支持、重复或顺序错误的段。', { id, at });
        previous = id;
        const decoder = decode.get(id);
        if (decoder) {
            const [key, read] = decoder;
            table[key] = read(section);
            section.close(key);
        }
        sections.push({ id, at, payload, size });
    }
    checkAbi(table);
    insist(WebAssembly.validate(bytes), 'invalid-wasm', '运行时字节码结构校验失败。');
    return {
        sha256: digestBytes(bytes),
        bytes: bytes.length,
        sections,
        entry: table.exports.run.index,
        functions: table.bodies.map((body, position) => {
            const index = position + table.imports.length;
            const range = {
                index,
                name: names.get(index) ?? (index === table.exports.run.index ? 'run' : null),
                ...body,
            };
            const signature = table.types[table.declarations[position]];
            const instructions = disassemble(bytes, range, {
                parameters: signature.parameters.length,
                functionCount: table.imports.length + table.bodies.length,
            });
            return { ...range, instructions };
        }),
    };
}

export function describeFrame(index, offset, module) {
    const range = module.functions.find((entry) => entry.index === index);
    const instruction = range?.instructions.find((item) => item.offset === offset);
    if (!instruction) {
        return { functionIndex: index, offset, verified: false };
    }
    return {
        functionIndex: index,
        offset,
        relative: offset - range.instructionStart,
        name: range.name,
        instruction,
        verified: true,
    };
}

export function wasmFrames(stack) {
    if (typeof stack !== 'string') return [];
    const result = [];
    const frame = /\bwasm-function\[(\d+)\]:0x([a-f0-9]+)\b/giu;
    for (const match of stack.matchAll(frame)) {
        if (result.length === 12) break;
        const functionIndex = Number(match[1]);
        const offset = Number.parseInt(match[2], 16);
        if (Number.isSafeInteger(functionIndex) && Number.isSafeInteger(offset)) {
            result.push({ functionIndex, offset });
        }
    }
    return result;
}


