
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { catalog, localArtifact } from '../src/lab/run.mjs';
import { insist } from '../src/protocol.mjs';

async function collect(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    const paths = await Promise.all(entries.map((entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) return collect(path);
        return entry.name.endsWith('.mjs') ? [path] : [];
    }));
    return paths.flat();
}

const directories = ['src', 'fixtures', 'scripts', 'tests'];
const sources = (await Promise.all(directories.map(collect))).flat().sort();
for (const path of sources) {
    execFileSync(process.execPath, ['--check', path], { stdio: 'inherit' });
}
for (const artifact of catalog()) {
    insist(WebAssembly.validate(localArtifact(artifact.name)), 'invalid-wasm', '样本编译检查失败。');
}
console.log(JSON.stringify({ node: process.versions.node, checkedSources: sources.length, validatedBinaries: catalog().length }));

