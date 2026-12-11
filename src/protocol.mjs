
export class EvidenceError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'EvidenceError';
        this.code = code;
        if (details !== undefined) this.details = details;
    }
}

export function insist(condition, code, message, details) {
    if (!condition) throw new EvidenceError(code, message, details);
}

export function plain(value, label, code = 'invalid-input') {
    insist(value !== null && typeof value === 'object' && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
    code, label + ' 必须是记录对象。');
    return value;
}

export function integer(value, min, max, label, code = 'invalid-input') {
    insist(Number.isSafeInteger(value) && value >= min && value <= max, code,
        label + ' 超出允许范围。', { min, max });
    return value;
}

export function shape(value, required, optional, label, code = 'invalid-input') {
    plain(value, label, code);
    const own = new Set(Object.keys(value));
    for (const field of required) {
        insist(own.has(field), code, label + ' 缺少 ' + field + '。');
        own.delete(field);
    }
    for (const field of optional) own.delete(field);
    insist(own.size === 0, code, label + ' 有未知字段。', [...own]);
    return value;
}

export const memory = Object.freeze({
    input: Object.freeze({ address: 16, bytes: 32 }),
    draft: Object.freeze({ address: 128, bytes: 16 }),
    published: Object.freeze({ address: 256, bytes: 16 }),
});

export const marks = Object.freeze({
    1: Object.freeze({ name: 'entered', region: 'input' }),
    2: Object.freeze({ name: 'prepared', region: 'draft' }),
    3: Object.freeze({ name: 'published', region: 'published' }),
    4: Object.freeze({ name: 'declined', region: 'draft' }),
});

export const publishedMagic = 0x5343414e;
export const maxBinary = 64 * 1024;
export const maxBundle = 256 * 1024;
// Safety cap on callbacks kept by the collector.  The byte budget below is
// the actual sampling limit; this only protects the collector from an
// unbounded flood after the budget has already been exhausted.
export const maxMarks = 1024;
export const maxSampleBudget = 64 * 1024;
export const defaultSampleBudget = maxSampleBudget;

// The budget counts the encoded stage-sample payload as stored (the hex body
// of a sample, two characters per observed byte).  It deliberately does not
// count frame metadata or region snapshots, so an exhausted budget still
// leaves a locatable marker for every stage that was reported but not
// sampled.
export function samplePayloadBytes(length) {
    return length * 2;
}

export function isHex(value, bytes) {
    return typeof value === 'string' && value.length === bytes * 2 && !/[^0-9a-f]/u.test(value);
}

export function shaFormat(value) {
    return isHex(value, 32);
}

export function outputWord(bytes) {
    return {
        count: bytes.readUInt32LE(0),
        sum: bytes.readUInt32LE(4),
        slot: bytes.readUInt32LE(8),
        seal: bytes.readUInt32LE(12),
    };
}

