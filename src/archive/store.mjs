
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, link, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical, parseUtf8, same } from '../evidence/canonical.mjs';
import { verifyBundle } from '../evidence/bundle.mjs';
import { EvidenceError, insist, integer, shaFormat, maxBundle } from '../protocol.mjs';

const MANAGED = 'evidence-v1';
const safeRead = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const maxEntries = 10_000;
const fileSuffix = '.json';

async function establish(path, create) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    try {
        const info = await lstat(path);
        insist(info.isDirectory() && !info.isSymbolicLink(), 'archive-path',
            '存档位置须为普通目录。', { entry: basename(path) });
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new EvidenceError('archive-missing', '找不到存档目录。', { entry: basename(path) });
        }
        throw error;
    }
}

async function readObject(path) {
    const fileEntry = await lstat(path);
    insist(fileEntry.isFile() && !fileEntry.isSymbolicLink(), 'archive-object',
        '证物路径必须是普通文件。');
    const handle = await open(path, safeRead);
    try {
        const info = await handle.stat();
        insist(info.isFile() && info.size > 0 && info.size <= maxBundle + 1,
            'archive-object', '证物文件大小或类型有误。');
        const bytes = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        insist(offset === info.size, 'archive-object', '读取过程中证物大小发生变化。');
        return parseUtf8(bytes.subarray(0, offset), '证物文件');
    } finally {
        await handle.close();
    }
}

async function saveTemporary(path, payload) {
    const handle = await open(path, 'wx', 0o600);
    try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
    } finally {
        await handle.close();
    }
}

function checkID(id) {
    insist(shaFormat(id), 'invalid-id', '证物编号需要完整的小写 SHA-256。');
    return id;
}

export class EvidenceStore {
    constructor(directory) {
        insist(typeof directory === 'string' && directory.length > 0 && !directory.includes('\u0000'),
            'archive-path', '须指定本地存档目录。');
        this.root = resolve(directory);
        this.directory = join(this.root, MANAGED);
    }

    async prepare(create) {
        await establish(this.root, create);
        await establish(this.directory, create);
    }

    async put(value) {
        const { bundle } = verifyBundle(value);
        await this.prepare(true);
        const path = this.path(bundle.id);
        const temporary = join(this.directory, '.pending-' + randomUUID());
        let reused = false;
        try {
            await saveTemporary(temporary, canonical(bundle) + '\n');
            try {
                await link(temporary, path);
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                const old = await this.read(bundle.id);
                insist(same(old.bundle, bundle), 'integrity-error', '相同编号已对应不同证物。');
                reused = true;
            }
        } finally {
            await unlink(temporary).catch((error) => {
                if (error.code !== 'ENOENT') throw error;
            });
        }
        return { id: bundle.id, reused, bundle };
    }

    path(id) {
        return join(this.directory, checkID(id) + fileSuffix);
    }

    async read(id) {
        const path = this.path(id);
        await this.prepare(false);
        let value;
        try {
            value = await readObject(path);
        } catch (error) {
            if (error.code === 'ENOENT') {
                throw new EvidenceError('not-found', '未找到对应编号的证物。', { id });
            }
            throw error;
        }
        insist(value?.id === id, 'integrity-error', '文件名和内部证物编号不一致。');
        return verifyBundle(value);
    }

    async inventory({ after, limit = 20 } = {}) {
        integer(limit, 1, 50, '每页证物数');
        if (after !== undefined) checkID(after);
        await this.prepare(false);
        const directory = await opendir(this.directory);
        const ids = [];
        let count = 0;
        for await (const entry of directory) {
            count++;
            insist(count <= maxEntries, 'archive-limit', '存档目录超过一次清点容量。');
            if (!entry.name.endsWith(fileSuffix)) continue;
            const candidate = entry.name.slice(0, -fileSuffix.length);
            if (shaFormat(candidate)) ids.push(candidate);
        }
        ids.sort();
        const visible = ids.filter((id) => after === undefined || id > after);
        const chosen = visible.slice(0, limit);
        const entries = [];
        for (const id of chosen) {
            try {
                const { bundle } = await this.read(id);
                entries.push({ id, verdict: bundle.report.status, scenario: bundle.input.name, valid: true });
            } catch (error) {
                if (!(error instanceof EvidenceError)) throw error;
                entries.push({ id, valid: false, error: error.code });
            }
        }
        return { entries, next: visible.length > limit ? chosen.at(-1) : null };
    }
}


