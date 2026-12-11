
import { inspectWasm } from '../binary/wasm.mjs';
import { normalizeCase, experimentalInput } from '../lab/case.mjs';
import { shape, insist, shaFormat, maxBinary, maxBundle } from '../protocol.mjs';
import { canonical, base64Bytes, digest, same } from './canonical.mjs';
import { interpret } from './interpret.mjs';

function runtimeInfo(value) {
    shape(value, ['node', 'v8', 'architecture'], [], '执行环境', 'invalid-evidence');
    for (const key of Object.keys(value)) {
        insist(typeof value[key] === 'string' && /^[A-Za-z0-9_.+-]{1,48}$/u.test(value[key]),
            'invalid-evidence', '执行环境字段无效。', { key });
    }
    return { node: value.node, v8: value.v8, architecture: value.architecture };
}

function artifactName(value) {
    insist(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(value),
        'invalid-evidence', '构件标签无效。');
    return value;
}

export function buildBundle({ artifact, module, binary, input, runtime, capture }) {
    const origin = {
        artifact: artifactName(artifact),
        wasm: binary.toString('base64'),
        sha256: module.sha256,
    };
    const payload = {
        schema: 1,
        origin,
        runtime: runtimeInfo(runtime),
        input,
        inputFingerprint: digest(experimentalInput(input)),
        capture,
    };
    const report = interpret({ capture, module, input });
    const content = { ...payload, report };
    const bundle = { id: digest(content), ...content };
    insist(Buffer.byteLength(canonical(bundle)) <= maxBundle, 'invalid-evidence', '证物超过封存大小上限。');
    return bundle;
}

export function verifyBundle(value) {
    shape(value, ['id', 'schema', 'origin', 'runtime', 'input', 'inputFingerprint', 'capture', 'report'],
        [], '封存证物', 'invalid-evidence');
    insist(value.schema === 1 && shaFormat(value.id), 'invalid-evidence', '封存标识或版本无效。');
    const { id, ...content } = value;
    insist(digest(content) === id, 'integrity-error', '封存内容与标识不匹配。');
    shape(value.origin, ['artifact', 'wasm', 'sha256'], [], '构件凭证', 'invalid-evidence');
    const binary = base64Bytes(value.origin.wasm, maxBinary, '原始构件字节');
    const module = inspectWasm(binary);
    insist(module.sha256 === value.origin.sha256, 'integrity-error', '构件指纹与原始字节不符。');
    const input = normalizeCase(value.input);
    insist(same(input, value.input), 'invalid-evidence', '工况编码不是规范形式。');
    const computed = buildBundle({
        artifact: value.origin.artifact,
        capture: value.capture,
        binary, module, input, runtime: value.runtime,
    });
    insist(computed.inputFingerprint === value.inputFingerprint, 'integrity-error', '工况指纹不符。');
    insist(same(computed.report, value.report), 'derivation-error', '封存结论与原始记录不一致。');
    insist(computed.id === id, 'integrity-error', '封存标识无法复算。');
    return { bundle: computed, module };
}

export function summarize(bundle) {
    const { id, runtime, origin, input, inputFingerprint, report } = bundle;
    return {
        id,
        artifact: origin.artifact,
        sha256: origin.sha256,
        runtime,
        scenario: input.name,
        inputFingerprint,
        status: report.status,
        terminal: report.terminal,
        order: report.observations.map((point) => point.mark),
        sampling: report.sampling,
        issues: report.issues,
        qualified: report.qualified,
        published: report.published,
        afterPublication: report.afterPublication,
    };
}

