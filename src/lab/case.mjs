
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { integer, insist, plain, shape } from '../protocol.mjs';

const maxInput = 8192;

export function normalizeCase(value) {
    shape(value, ['schema', 'name', 'pixels', 'limit', 'slot'], [], '台架工况');
    insist(value.schema === 1, 'invalid-input', '无法识别工况版本。');
    const { name, pixels } = value;
    insist(typeof name === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(name),
        'invalid-input', '工况名称用小写字母、数字和连字符。');
    insist(Array.isArray(pixels) && pixels.length >= 4 && pixels.length <= 32,
        'invalid-input', '单图块需要 4 至 32 个合成字节。');
    return {
        schema: 1,
        name,
        pixels: Array.from(pixels, (pixel, index) => integer(pixel, 0, 255, '像素 ' + index)),
        limit: integer(value.limit, 1, 8160, '累积上限'),
        slot: integer(value.slot, 1, 65535, '图块槽位'),
    };
}

export async function loadCase(path) {
    const handle = await open(path, 'r');
    const scratch = Buffer.alloc(maxInput + 1);
    let count = 0;
    try {
        const file = await handle.stat();
        insist(file.isFile() && file.size <= maxInput, 'invalid-input', '工况须为限长普通文件。');
        while (count < scratch.length) {
            const { bytesRead } = await handle.read(scratch, count, scratch.length - count, count);
            if (bytesRead === 0) break;
            count += bytesRead;
        }
        insist(count === file.size, 'invalid-input', '读取工况时文件长度变化。');
    } finally {
        await handle.close();
    }
    const bytes = scratch.subarray(0, count);
    let value;
    try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        insist(false, 'invalid-input', '工况文件须为 UTF-8 JSON。', { name: basename(path) });
    }
    plain(value, '工况');
    return normalizeCase(value);
}

export function experimentalInput(scenario) {
    const { pixels, limit, slot } = scenario;
    return { pixels, limit, slot };
}


