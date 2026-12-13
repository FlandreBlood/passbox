import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonWithRetry, withDirectoryLockAsync, writeAtomicJson } from '../observability/index.js';
import { readIdentifier } from '../session/input-bindings.js';
function canonical(input) {
    if (Array.isArray(input))
        return input.map(canonical);
    if (!input || typeof input !== 'object')
        return input;
    return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([k, v]) => [k, canonical(v)]));
}
// A launch with no separate preflight must be treated as uncertain from the start.
export function oncePerRequest(dir, name, args, launch) {
    return withRequestReceipt(dir, name, args, reserve => {
        reserve();
        return launch();
    });
}
// Hold the request lock through validation. Reserve immediately before the first
// effect, so no rejected request consumes an ID and no uncertain effect is replayed.
export async function withRequestReceipt(dir, name, args, prepareAndLaunch) {
    if (args.request_id === undefined)
        return prepareAndLaunch(() => { });
    const id = readIdentifier(args.request_id, 'request_id');
    const key = createHash('sha256').update(id).digest('hex');
    const fingerprint = createHash('sha256').update(JSON.stringify([name, canonical(args)])).digest('hex');
    const file = path.join(dir, 'requests', key + '.json');
    return withDirectoryLockAsync(file + '.lock', async () => {
        if (fs.existsSync(file)) {
            const prior = readJsonWithRetry(file);
            if (prior.fingerprint !== fingerprint)
                throw new Error('request_id already belongs to a different request.');
            if (prior.result === undefined)
                throw new Error('Unconfirmed request. Inspect the task board before reissuing with a new request_id.');
            return { ...prior.result, replayed: true };
        }
        let reserved = false;
        const result = await prepareAndLaunch(() => {
            if (reserved)
                return;
            writeAtomicJson(file, { fingerprint });
            reserved = true;
        });
        writeAtomicJson(file, { fingerprint, result });
        return result;
    });
}
export function readRunOptions(raw) {
    const seconds = raw.run_timeout_seconds;
    if (seconds !== undefined && (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400)) {
        throw new Error('run_timeout_seconds must be an integer between 1 and 86400.');
    }
    if (raw.inputs !== undefined && !Array.isArray(raw.inputs))
        throw new Error('inputs must be an array.');
    for (const key of ['instruction', 'workspace', 'objective', 'task_id', 'model', 'reasoning_effort']) {
        if (raw[key] !== undefined && typeof raw[key] !== 'string')
            throw new Error(`${key} must be a string.`);
    }
    if (raw.reset_context !== undefined && typeof raw.reset_context !== 'boolean')
        throw new Error('reset_context must be a boolean, e.g. false.');
    const rev = raw.expected_revision;
    if (rev !== undefined && (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0))
        throw new Error('expected_revision must be a nonnegative integer.');
    return { inputs: raw.inputs, timeoutMs: seconds === undefined ? undefined : seconds * 1000, expected_revision: rev };
}
