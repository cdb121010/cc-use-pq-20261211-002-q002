
import { insist, integer } from '../protocol.mjs';

export class Reader {
    constructor(bytes, from = 0, to = bytes.length) {
        this.bytes = bytes;
        this.pos = from;
        this.end = to;
    }

    get rest() {
        return this.end - this.pos;
    }

    take(count) {
        integer(count, 0, this.rest, '模块字段长度', 'invalid-wasm');
        const start = this.pos;
        this.pos += count;
        return this.bytes.subarray(start, this.pos);
    }

    fork(count) {
        const start = this.pos;
        this.take(count);
        return new Reader(this.bytes, start, this.pos);
    }

    byte() {
        return this.take(1)[0];
    }

    u32() {
        let value = 0;
        for (let offset = 0; offset < 5; offset++) {
            const byte = this.byte();
            insist(offset !== 4 || byte <= 0x0f, 'invalid-wasm', 'u32 LEB 超界。');
            value += (byte & 0x7f) * 2 ** (7 * offset);
            if (byte < 0x80) return value;
        }
        insist(false, 'invalid-wasm', 'u32 LEB 没有终止字节。');
    }

    list(read, cap) {
        const count = integer(this.u32(), 0, cap, '向量项数', 'invalid-wasm');
        return Array.from({ length: count }, (_, index) => read(this, index));
    }

    name() {
        const count = integer(this.u32(), 0, 96, '名称长度', 'invalid-wasm');
        const value = this.take(count);
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(value);
        } catch {
            insist(false, 'invalid-wasm', '模块名称并非有效 UTF-8。');
        }
    }

    close(section) {
        insist(this.rest === 0, 'invalid-wasm', section + ' 留有无法解读的字节。');
    }
}

