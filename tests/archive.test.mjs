
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { EvidenceStore } from '../src/archive/store.mjs';
import { execute } from '../src/lab/run.mjs';
import { digest, canonical } from '../src/evidence/canonical.mjs';
import { cli, temp, standard, bright } from './support.mjs';

test('identical runs deduplicate across concurrent writers with no scratch file left', async (t) => {
    const store = new EvidenceStore(await temp(t));
    const input = { artifact: 'reference', scenario: standard };
    const same = await Promise.all([execute(input), execute(input)]);
    assert.equal(same[0].id, same[1].id);
    const saved = await Promise.all(same.map((bundle) => store.put(bundle)));
    assert.equal(saved.filter((result) => !result.reused).length, 1);
    assert.equal(saved[0].id, saved[1].id);
    const entries = await readdir(store.directory);
    assert.deepEqual(entries, [same[0].id + '.json']);
    const persisted = await store.read(same[0].id);
    assert.deepEqual(persisted.bundle, same[0]);
});

test('deterministic inventory paginates past a corrupted item without treating it as usable', async (t) => {
    const store = new EvidenceStore(await temp(t));
    const amounts = await Promise.all([
        execute({ artifact: 'reference', scenario: standard }),
        execute({ artifact: 'reference', scenario: bright }),
        execute({ artifact: 'early', scenario: bright }),
    ]);
    for (const item of amounts) await store.put(item);
    const sorted = amounts.map((item) => item.id).sort();
    const name = store.path(sorted[1]);
    await writeFile(name, JSON.stringify({ id: sorted[1], schema: 1 }));
    const page1 = await store.inventory({ limit: 1 });
    assert.equal(page1.entries[0].id, sorted[0]);
    assert.equal(page1.entries[0].valid, true);
    assert.equal(page1.next, sorted[0]);
    const page2 = await store.inventory({ limit: 1, after: page1.next });
    assert.equal(page2.entries[0].id, sorted[1]);
    assert.equal(page2.entries[0].valid, false);
    assert.equal(page2.entries[0].error, 'invalid-evidence');
    assert.equal(page2.next, sorted[1]);
    const finalPage = await store.inventory({ limit: 20, after: page2.next });
    assert.equal(finalPage.entries.length, 1);
    assert.equal(finalPage.entries[0].id, sorted[2]);
    assert.equal(finalPage.next, null);
});

test('collision with damaged evidence is reported instead of replacing the existing path', async (t) => {
    const store = new EvidenceStore(await temp(t));
    const run = await execute({ artifact: 'reference', scenario: standard });
    await store.put(run);
    const name = store.path(run.id);
    const corrupt = Buffer.from('corrupted proof\n');
    await writeFile(name, corrupt);
    await assert.rejects(store.put(run), { code: 'invalid-evidence' });
    assert.deepEqual(await readFile(name), corrupt);
    assert.deepEqual(await readdir(store.directory), [run.id + '.json']);
});

test('store rejects invalid routes, links, oversized objects, and missing IDs', async (t) => {
    const directory = await temp(t);
    const store = new EvidenceStore(join(directory, 'works'));
    const id = 'c'.repeat(64);
    assert.throws(() => store.path('../distractor'), { code: 'invalid-id' });
    await assert.rejects(store.read(id), { code: 'archive-missing' });
    await mkdir(store.directory, { recursive: true });
    await assert.rejects(store.read(id), { code: 'not-found' });
    const foreignFile = join(directory, 'outside.json');
    await writeFile(foreignFile, '{"external": true}');
    await symlink(foreignFile, store.path(id));
    await assert.rejects(store.read(id), { code: 'archive-object' });
    const giant = 'e'.repeat(64);
    await writeFile(store.path(giant), Buffer.alloc(256 * 1024 + 2, 0x61));
    await assert.rejects(store.read(giant), { code: 'archive-object' });
    assert.equal((await readFile(foreignFile, 'utf8')).trim(), '{"external": true}');
});

test('full CLI workflow validates no publication, partial trap and leaked output with exact receipts', async (t) => {
    const store = await temp(t);
    const plain = cli('run', '--store', store, '--artifact', 'reference', '--case', 'fixtures/bright.json');
    const leaked = cli('run', '--store', store, '--artifact', 'early', '--case', 'fixtures/bright.json');
    assert.equal(plain.status, 0);
    assert.equal(leaked.status, 0);
    assert.equal(plain.data.status, 'declined');
    assert.equal(leaked.data.status, 'unsafe-publication');
    const explain = cli('inspect', '--store', store, leaked.data.id, '--stage', '3');
    assert.equal(explain.status, 0);
    assert.equal(explain.data.event.mark, 'published');
    assert.deepEqual(explain.data.sites.map(({ site }) => site.functionIndex), [3, 1]);
    assert.equal(explain.data.sites[0].instructions.find((item) => item.current).name, 'call');
    const region = cli('inspect', '--store', store, leaked.data.id, '--region', 'published');
    assert.equal(region.data.before, '0'.repeat(32));
    assert.notEqual(region.data.after, region.data.before);
    const attribution = cli('inspect', '--store', store, leaked.data.id, '--function', '1');
    assert.equal(attribution.data.terminal.length, 1);
    const difference = cli('compare', '--store', store, plain.data.id, leaked.data.id);
    assert.equal(difference.data.result.publicationChanged, true);
    const verified = cli('verify', '--store', store, leaked.data.id);
    assert.equal(verified.data.verified, true);
    const replayed = cli('replay', '--store', store, leaked.data.id);
    assert.equal(replayed.data.exact, true);
    assert.equal(replayed.data.rerun.status, 'unsafe-publication');
});

test('CLI rejects bad inputs consistently without making success evidence', async (t) => {
    const path = await temp(t);
    const directory = join(path, 'cases');
    await mkdir(directory);
    const invalid = join(path, 'invalid.json');
    await writeFile(invalid, '{"schema":1');
    const bad = cli('run', '--store', directory, '--artifact', 'reference', '--case', invalid);
    assert.equal(bad.status, 2);
    assert.equal(bad.error.error, 'invalid-input');
    const long = join(path, 'large.json');
    await writeFile(long, ' '.repeat(8193));
    const large = cli('run', '--store', directory, '--artifact', 'reference', '--case', long);
    assert.equal(large.status, 2);
    const option = cli('run', '--store', directory, '--artifact', 'reference', '--case',
        'fixtures/normal.json', '--timeout-ms', '1e3');
    assert.equal(option.status, 2);
    assert.equal(option.error.error, 'usage');
    const weird = cli('list', '--store', directory, '--store', path);
    assert.equal(weird.status, 2);
    assert.equal(weird.error.error, 'usage');
    const deadline = cli('run', '--store', directory, '--artifact', 'stalled',
        '--case', 'fixtures/normal.json', '--timeout-ms', '160');
    assert.equal(deadline.status, 1);
    assert.equal(deadline.error.error, 'execution-timeout');
    assert.deepEqual(await readdir(directory), []);
});

test('offline verification and exact replay have separate integrity and origin gates', async (t) => {
    const store = new EvidenceStore(await temp(t));
    const run = await execute({ artifact: 'shifted', scenario: standard });
    const { id, ...content } = run;
    const otherBytes = { ...content, origin: { ...run.origin, artifact: 'reference' } };
    const renamed = { ...otherBytes, id: digest(otherBytes) };
    await store.put(renamed);
    const claimed = cli('verify', '--store', store.root, renamed.id);
    assert.equal(claimed.data.verified, true);
    assert.equal(claimed.data.sha256, run.origin.sha256);
    const cannotRun = cli('replay', '--store', store.root, renamed.id);
    assert.equal(cannotRun.status, 1);
    assert.equal(cannotRun.error.error, 'artifact-changed');
    const actual = await store.read(renamed.id);
    assert.equal(canonical(actual.bundle), canonical(renamed));
    assert.notEqual(renamed.id, id);
});

