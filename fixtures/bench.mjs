
import { publishedMagic } from '../src/protocol.mjs';

const flavors = Object.freeze({
    reference: { names: true },
    early: { names: true, early: true },
    interrupted: { names: true, trap: true },
    quiet: { names: true, quiet: true },
    shifted: { relocate: true },
    inaccurate: { names: true, mismatch: true },
    stalled: { names: true, stalled: true },
    overfull: { names: true, overfull: true },
    verbose: { names: true, progress: 24 },
    'verbose-trap': { names: true, progress: 24, trapProgress: true },
});

const I32 = 0x7f;
const VOID = 0x40;
const END = 0x0b;

function leb(n) {
    const bytes = [];
    do {
        const byte = n & 127;
        n >>>= 7;
        bytes.push(byte | (n ? 128 : 0));
    } while (n);
    return bytes;
}

function signed(n) {
    const bytes = [];
    while (true) {
        const byte = n & 127;
        n >>= 7;
        const last = (n === 0 && (byte & 64) === 0) || (n === -1 && (byte & 64) !== 0);
        bytes.push(byte | (last ? 0 : 128));
        if (last) return bytes;
    }
}

const str = (s) => {
    const bytes = [...Buffer.from(s)];
    return [...leb(bytes.length), ...bytes];
};
const vec = (...items) => [...leb(items.length), ...items.flat()];
const chunk = (bytes) => [...leb(bytes.length), ...bytes];
const section = (n, body) => [n, ...chunk(body)];
const type = (args, results) => [0x60, ...vec(...args), ...vec(...results)];
const local = (i) => [0x20, ...leb(i)];
const set = (i) => [0x21, ...leb(i)];
const constant = (n) => [0x41, ...signed(n)];
const call = (i) => [0x10, ...leb(i)];
const pushMark = (tag, address, length) =>
    [...constant(tag), ...constant(address), ...length, ...call(0)];
const i32Store = (address, value) => [...constant(address), ...value, 0x36, 2, 0];
const emitBody = (locals, instructions) => chunk([
    ...(locals === 0 ? [0] : [1, locals, I32]),
    ...instructions,
    END,
]);

function scan() {
    // count and index are unsigned. The host only supplies one tile's input region.
    return emitBody(2, [
        0x02, VOID,
        0x03, VOID,
        ...local(1), ...local(0), 0x4f, 0x0d, 1,
        ...local(2), ...constant(16), ...local(1), 0x6a, 0x2d, 0, 0, 0x6a, ...set(2),
        ...local(1), ...constant(1), 0x6a, ...set(1),
        0x0c, 0,
        END, END,
        ...local(2),
    ]);
}

function publish(flavor) {
    return emitBody(0, [
        ...i32Store(256, local(0)),
        ...i32Store(260, flavor.mismatch ? [...local(1), ...constant(1), 0x6a] : local(1)),
        ...i32Store(264, local(2)),
        ...i32Store(268, constant(publishedMagic)),
        ...pushMark(3, 256, constant(16)),
    ]);
}

function run(flavor) {
    const prepare = [
        ...i32Store(128, local(0)),
        ...i32Store(132, local(3)),
        ...i32Store(136, local(2)),
        ...i32Store(140, constant(0)),
    ];
    const commit = [...local(0), ...local(3), ...local(2), ...call(3)];
    // A new component may report preparation progress more than once for the
    // same tile.  Each report is a real observation point, not an error.
    const progress = flavor.progress
        ? Array.from({ length: flavor.progress }, () => pushMark(2, 128, constant(16))).flat()
        : [];
    let refusal;
    if (flavor.early) refusal = [...commit, 0x00];
    else if (flavor.trap) refusal = [0x00];
    else refusal = [...pushMark(4, 128, constant(16)), ...constant(0), 0x0f];
    return emitBody(1, [
        ...(flavor.relocate ? Array(24).fill(0x01) : []),
        ...pushMark(1, 16, local(0)),
        ...(flavor.overfull ? Array.from({length: 18}, () => pushMark(1, 16, local(0))).flat() : []),
        ...(flavor.stalled ? [0x03, VOID, 0x0c, 0, END] : []),
        ...local(0), ...call(2), ...set(3),
        ...prepare,
        ...(flavor.quiet ? [] : pushMark(2, 128, constant(16))),
        ...progress,
        ...(flavor.trapProgress ? [0x00] : []),
        ...local(3), ...local(1), 0x4b, 0x04, VOID,
        ...refusal, END,
        ...commit,
        ...constant(1),
    ]);
}

export const flavorsAvailable = Object.freeze(Object.keys(flavors));

export function fixtureBytes(flavorName) {
    if (!Object.hasOwn(flavors, flavorName)) return null;
    const flavor = flavors[flavorName];
    const types = section(1, vec(
        type([I32, I32, I32], []),
        type([I32, I32, I32], [I32]),
        type([I32], [I32]),
    ));
    const imports = section(2, vec([...str('lab'), ...str('observe'), 0, 0]));
    const functions = section(3, vec(1, 2, 0));
    const memory = section(5, vec([1, 1, 1]));
    const exports = section(7, vec([...str('memory'), 2, 0], [...str('run'), 0, 1]));
    const bodies = section(10, vec(run(flavor), scan(), publish(flavor)));
    const labels = vec([0, ...str('observe')], [1, ...str('scan_tile')],
        [2, ...str('accumulate')], [3, ...str('install_result')]);
    const names = flavor.names ? section(0, [...str('name'), 1, ...chunk(labels)]) : [];
    return Buffer.from([0, 97, 115, 109, 1, 0, 0, 0,
        ...types, ...imports, ...functions, ...memory, ...exports, ...bodies, ...names]);
}

