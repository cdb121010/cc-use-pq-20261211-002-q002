
import { createHash } from 'node:crypto';
import { EvidenceError, insist, plain } from '../protocol.mjs';

function emit(value, stack) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return JSON.stringify(value);
    }
    if (typeof value === 'number') {
        insist(Number.isSafeInteger(value) && !Object.is(value, -0),
            'invalid-evidence', '证物只接受安全整数。');
        return String(value);
    }
    insist(value !== undefined && !stack.has(value), 'invalid-evidence', '证物含循环或缺失字段。');
    stack.add(value);
    let result;
    if (Array.isArray(value)) {
        insist(Object.keys(value).length === value.length, 'invalid-evidence', '证物数组须紧密连续。');
        result = '[' + Array.from(value, (item) => emit(item, stack)).join(',') + ']';
    } else {
        plain(value, '证物字段', 'invalid-evidence');
        result = '{' + Object.keys(value).sort().map((key) =>
            JSON.stringify(key) + ':' + emit(value[key], stack)).join(',') + '}';
    }
    stack.delete(value);
    return result;
}

export function canonical(value) {
    return emit(value, new Set());
}

export function digestBytes(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

export function digest(value) {
    return digestBytes(canonical(value));
}

export function same(left, right) {
    return canonical(left) === canonical(right);
}

export function parseUtf8(bytes, label) {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch (error) {
        throw new EvidenceError('invalid-evidence', label + '无法解析。', { reason: error.name });
    }
}

export function base64Bytes(encoded, max, label) {
    insist(typeof encoded === 'string' && encoded.length <= Math.ceil(max / 3) * 4,
        'invalid-evidence', label + '超过大小上限。');
    const bytes = Buffer.from(encoded, 'base64');
    insist(bytes.length <= max && bytes.toString('base64') === encoded,
        'invalid-evidence', label + '不是规范 Base64。');
    return bytes;
}

