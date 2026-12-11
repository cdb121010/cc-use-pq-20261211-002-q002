
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { normalizeCase } from '../src/lab/case.mjs';

export const standard = normalizeCase({
    schema: 1,
    name: 'test-tile',
    pixels: [7, 11, 5, 9, 10, 22, 6, 3],
    limit: 73,
    slot: 11,
});

export const bright = { ...standard, name: 'test-bright', limit: 72 };

export async function temp(t) {
    const dir = await mkdtemp(join(tmpdir(), 'specimen-evidence-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}

export function cli(...args) {
    const command = spawnSync(process.execPath, ['src/cli.mjs', ...args], {
        encoding: 'utf8',
        cwd: new URL('../', import.meta.url),
        timeout: 8_000,
    });
    if (command.error) throw command.error;
    return {
        status: command.status,
        data: command.stdout ? JSON.parse(command.stdout) : null,
        error: command.stderr ? JSON.parse(command.stderr) : null,
    };
}

