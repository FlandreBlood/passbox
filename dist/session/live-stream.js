import fs from 'node:fs';
import path from 'node:path';
import { parseExecutorReportText } from '../adapters/codex-schema.js';
import { isCliNotice } from '../adapters/codex-adapter.js';
import { truncateUtf8ByBytes } from '../firewall/budgets.js';
import { redactArgv, redactSensitiveText } from '../observability/redact.js';
import { readTokenUsage } from '../token-usage.js';
import { resolveWorkspaceFileLink } from './board-links.js';
export function reviewCounts(review, blockers, counter_evidence) {
    return { findings: review.findings.length, coverage: review.coverage.length,
        limitations: review.limitations.length, blockers, counter_evidence };
}
// Older adapters recorded CLI notices as failed activities. Keep the archived
// data intact and normalize only known messages for display and time matching.
export function displayActivity(item) {
    return item.kind === 'notice' && item.status === 'failed' && isCliNotice(item.label.replace(/^notice:\s*/i, ''))
        ? { ...item, status: 'info' } : item;
}
// Work on complete records so a credential prefix or item id is never lost
// when the seek lands inside a long command, JSON string or diagnostic.
function readTail(file, bytes, minSuffixBytes = 1) {
    if (!fs.existsSync(file))
        return { text: '', offset: 0 };
    const fd = fs.openSync(file, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        const buffer = Buffer.alloc(Math.min(bytes, size));
        let offset = size - buffer.length;
        const read = fs.readSync(fd, buffer, 0, buffer.length, offset);
        const end = buffer.subarray(0, read);
        const newline = end.indexOf(10);
        if (offset && newline >= 0 && read - newline - 1 >= minSuffixBytes) {
            return { text: end.toString('utf8', newline + 1), offset: offset + newline + 1 };
        }
        // A single event can exceed the normal read window. Recover its beginning
        // before parsing and redacting, then apply the normal output budgets.
        const chunks = [end];
        while (offset > 0) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, offset));
            offset -= chunk.length;
            fs.readSync(fd, chunk, 0, chunk.length, offset);
            const start = chunk.lastIndexOf(10) + 1;
            chunks.push(chunk.subarray(start));
            if (start) {
                offset += start;
                break;
            }
        }
        return { text: Buffer.concat(chunks.reverse()).toString('utf8'), offset };
    }
    finally {
        fs.closeSync(fd);
    }
}
function safeText(value, bytes = 4096, tail = false, entry) {
    if (value == null)
        return '';
    const clean = redactSensitiveText(typeof value === 'string' ? value : JSON.stringify(value, (_key, val) => typeof val === 'string' ? redactSensitiveText(val) : val));
    if (Buffer.byteLength(clean) <= bytes)
        return clean;
    if (entry)
        entry.truncated = true;
    if (tail) {
        const buf = Buffer.from(clean);
        let start = buf.length - bytes;
        while ((buf[start] & 0xc0) === 0x80)
            start++;
        return buf.toString('utf8', start);
    }
    return truncateUtf8ByBytes(clean, bytes).text;
}
function eventStatus(event, item, kind) {
    if (item.status === 'declined')
        return 'declined';
    if (item.status === 'canceled' || item.status === 'cancelled')
        return 'canceled';
    if (item.error || item.status === 'failed' || event.endsWith('.failed') || kind === 'error' ||
        (typeof item.exit_code === 'number' && item.exit_code !== 0))
        return 'failed';
    if (event.endsWith('.completed') || item.status === 'completed')
        return 'completed';
    if (/\.(started|updated)$/.test(event))
        return 'running';
    return 'info';
}
const fields = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const activeStatuses = new Set(['pending', 'pending_init', 'pendinginit', 'queued', 'starting', 'in_progress', 'inprogress', 'running', 'working']);
const terminalStatuses = new Set(['completed', 'done', 'failed', 'errored', 'cancelled', 'canceled', 'shutdown', 'closed', 'not_found', 'interrupted']);
const isAgentStatus = (value) => activeStatuses.has(value.toLowerCase()) || terminalStatuses.has(value.toLowerCase());
function recordCollaboration(item, entry, agents) {
    const touched = new Map(entry.subagents?.map(agent => [agent.id, agent]));
    const text = (value, limit) => typeof value === 'string'
        ? safeText(value, limit, false, entry).replace(/[\x00-\x1f]/g, ' ').trim() : '';
    function record(value, mapId) {
        const row = fields(value);
        const id = text(row.agent_id ?? row.thread_id ?? row.id ?? mapId, 120);
        if (!id)
            return;
        const state = row.status ?? row.state ?? value;
        const variant = Object.keys(fields(state)).find(isAgentStatus);
        const status = text(variant ?? state, 48).toLowerCase();
        const previous = agents.get(id);
        const currentStatus = status || previous?.status || (item.tool === 'spawn_agent' ? 'pending' : 'unknown');
        const agent = { ...previous, id, status: currentStatus, active: activeStatuses.has(currentStatus),
            updated_at: entry.updated_at ?? previous?.updated_at ?? null };
        const stamp = row.updated_at;
        if (typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)))
            agent.updated_at = new Date(stamp).toISOString();
        const name = text(row.name ?? row.nickname ?? row.agent_nickname ?? row.agent_name, 96);
        const role = text(row.role ?? row.agent_role ?? row.agent_type, 64);
        const tool = text(item.tool ?? row.tool, 96);
        const summary = text(row.summary ?? row.message ?? (variant && fields(state)[variant]), 256);
        if (name)
            agent.name = name;
        if (role)
            agent.role = role;
        if (tool)
            agent.tool = tool;
        if (summary)
            agent.summary = summary;
        agents.delete(id);
        agents.set(id, agent);
        touched.set(id, agent);
    }
    function readStates(value) {
        if (Array.isArray(value)) {
            for (const row of value)
                record(row);
        }
        else if (fields(value).agent_id || fields(value).thread_id || fields(value).id) {
            record(value);
        }
        else {
            for (const [id, row] of Object.entries(fields(value))) {
                const agent = fields(row);
                if (agent.status || agent.state || Object.keys(agent).some(isAgentStatus) || (typeof row === 'string' && isAgentStatus(row))) {
                    record(row, id);
                }
            }
        }
    }
    if (Array.isArray(item.receiver_thread_ids)) {
        for (const id of item.receiver_thread_ids)
            if (typeof id === 'string')
                record({}, id);
    }
    let result = item.result;
    if (typeof result === 'string' && /^\s*[[{]/.test(result)) {
        try {
            result = JSON.parse(result);
        }
        catch { /* Free-form native result. */ }
    }
    const nested = fields(result);
    if (nested.agents_states || nested.agent_statuses) {
        readStates(nested.agents_states);
        readStates(nested.agent_statuses);
    }
    else {
        readStates(typeof nested.status === 'object' && !nested.agent_id && !nested.id && !nested.thread_id ? nested.status : result);
    }
    readStates(item.agents_states);
    readStates(item.agent_statuses);
    if (touched.size) {
        entry.subagents = boundAgents(touched, 12, 4096);
        entry.truncated ||= entry.subagents.length < touched.size;
    }
}
function boundAgents(agents, limit, bytes) {
    const result = [];
    bytes -= 2; // Array delimiters on the wire.
    for (const agent of [...agents.values()].reverse()) {
        bytes -= Buffer.byteLength(JSON.stringify(agent)) + 1;
        if (result.length === limit || bytes < 0)
            break;
        result.push(agent);
    }
    return result.reverse();
}
// The visible timeline is a tail. An agent can keep working long after its
// spawn leaves that window. Project just collaboration and usage from complete
// appended records, without opening every other task's artifacts on each poll.
export class RunTelemetryReader {
    cursors = new Map();
    read(file) {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        let cursor = this.cursors.get(file);
        if (!cursor || cursor.inode !== stat?.ino || cursor.offset > stat.size ||
            (stat.size === cursor.offset && stat.mtimeMs !== cursor.mtime)) {
            cursor = { inode: stat?.ino ?? 0, offset: 0, mtime: 0, agents: new Map(), tools: new Map() };
        }
        if (stat && cursor.offset < stat.size) {
            const fd = fs.openSync(file, 'r');
            try {
                let pos = cursor.offset;
                let fragments = [];
                while (pos < stat.size) {
                    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size - pos));
                    const length = fs.readSync(fd, chunk, 0, chunk.length, pos);
                    if (!length)
                        break;
                    const data = chunk.subarray(0, length);
                    let start = 0;
                    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
                        const part = data.subarray(start, end);
                        const line = fragments.length ? Buffer.concat([...fragments, part]) : part;
                        this.observe(cursor, line);
                        fragments = [];
                        start = end + 1;
                        cursor.offset = pos + start;
                    }
                    if (start < length)
                        fragments.push(data.subarray(start));
                    pos += length;
                }
            }
            finally {
                fs.closeSync(fd);
            }
            cursor.mtime = stat.mtimeMs;
        }
        this.cursors.delete(file);
        this.cursors.set(file, cursor);
        if (this.cursors.size > 64)
            this.cursors.delete(this.cursors.keys().next().value);
        return { subagents: boundAgents(cursor.agents, 32, 8192), count: cursor.agents.size,
            active_subagents: [...cursor.agents.values()].filter(a => a.active).length, usage: cursor.usage };
    }
    observe(cursor, line) {
        if (!line.includes('collab_tool_call') && !line.includes('turn.completed') &&
            !line.includes('agents_states') && !line.includes('agent_statuses') && !line.includes('"result"'))
            return;
        let ev;
        try {
            ev = fields(JSON.parse(line.toString('utf8')));
        }
        catch {
            return;
        }
        if (ev.type === 'turn.completed')
            cursor.usage = readTokenUsage(ev.usage) ?? cursor.usage;
        const item = fields(ev.item ?? ev);
        const id = typeof item.id === 'string' ? safeText(item.id, 128) : '';
        if (item.type !== 'collab_tool_call' && (item.type || !cursor.tools.has(id)))
            return;
        const tool = safeText(item.tool ?? cursor.tools.get(id), 96);
        if (id)
            cursor.tools.set(id, tool);
        const stamp = ev.timestamp ?? item.timestamp ?? ev.at;
        const entry = { key: id, kind: 'collab_tool_call', text: tool, status: 'info', at: null };
        if (typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)))
            entry.updated_at = new Date(stamp).toISOString();
        recordCollaboration({ ...item, tool }, entry, cursor.agents);
        if (id && (ev.type === 'item.completed' || ev.type === 'item.failed'))
            cursor.tools.delete(id);
    }
}
export function readLiveStream(archive, taskId, workspace, run, meta, telemetry) {
    const paths = archive.runPaths(taskId, run.run_id);
    const traceFile = !fs.existsSync(paths.rawTraceFile) && run.published_revision != null
        ? path.join(archive.revisionDir(taskId, run.published_revision), 'raw_trace.jsonl')
        : paths.rawTraceFile;
    const trace = readTail(traceFile, 2 * 1024 * 1024);
    const activities = (fs.existsSync(paths.activitiesFile)
        ? archive.readRunActivities(taskId, run.run_id) : meta?.activities ?? []).map(displayActivity);
    // Native events often omit wall-clock time. Pair the metadata emitted by
    // the same adapter callback with its trace occurrence when available.
    const times = new Map();
    for (const a of activities) {
        if (a.kind === 'phase' || a.label.startsWith('verify['))
            continue;
        const key = a.kind + '/' + a.status;
        const bucket = times.get(key) ?? [];
        bucket.push(a.at);
        times.set(key, bucket);
    }
    const timeline = new Map();
    const agents = new Map();
    let usage;
    let offset = trace.offset;
    for (const line of trace.text.split('\n')) {
        const position = offset;
        offset += Buffer.byteLength(line) + 1;
        if (!line.trim())
            continue;
        let ev;
        try {
            ev = fields(JSON.parse(line));
        }
        catch {
            continue;
        } // Partial concurrent append.
        const item = ev.item ? fields(ev.item) : ev;
        const event = String(ev.type ?? '');
        const eventUsage = readTokenUsage(ev.usage);
        if (event === 'turn.completed' && eventUsage)
            usage = eventUsage;
        const entryUsage = ev.item ? readTokenUsage(item.usage) ?? eventUsage : eventUsage;
        const key = !event.startsWith('turn.') && typeof item.id === 'string' ? 'item:' + safeText(item.id, 128) : 'trace:' + position;
        const previous = timeline.get(key);
        const notice = item.type === 'error' && event === 'item.completed' && item.status !== 'failed' && !item.error &&
            !(typeof item.exit_code === 'number' && item.exit_code !== 0) && isCliNotice(item.message);
        const kind = notice ? 'notice' : safeText(event.startsWith('turn.') ? 'turn' : item.type ?? previous?.kind ?? event, 96);
        if (!entryUsage && !previous?.usage && !['reasoning', 'command_execution', 'mcp_tool_call', 'web_search', 'collab_tool_call',
            'file_change', 'agent_message', 'turn', 'phase', 'error', 'notice'].includes(kind))
            continue;
        const status = notice ? 'info' : eventStatus(event, item, kind);
        const activityKind = { command_execution: 'command', mcp_tool_call: 'tool', web_search: 'tool',
            agent_message: 'notice', error: 'notice' }[kind] ?? kind;
        const observed = !trace.offset && event !== 'item.updated' &&
            !(kind === 'agent_message' && status !== 'completed')
            ? times.get(activityKind + '/' + (status === 'running' ? 'started' : status))?.shift() : null;
        const stamp = ev.timestamp ?? item.timestamp ?? ev.at ?? observed;
        const at = typeof stamp === 'string' && Number.isFinite(Date.parse(stamp))
            ? new Date(stamp).toISOString() : null;
        const entry = { key, text: kind, ...previous, kind, status, at: previous?.at ?? at };
        if (entryUsage)
            entry.usage = entryUsage;
        if (at)
            entry.updated_at = at;
        if (typeof item.duration_ms === 'number')
            entry.duration_ms = item.duration_ms;
        else if (previous?.at && at)
            entry.duration_ms = Math.max(0, Date.parse(at) - Date.parse(previous.at));
        if (kind === 'command_execution') {
            if (item.command != null)
                entry.command = entry.text = safeText(item.command, 4096, false, entry);
            if (typeof item.exit_code === 'number')
                entry.exit_code = item.exit_code;
            const output = item.aggregated_output ?? item.output;
            if (output != null)
                entry.aggregated_output = safeText(output, 4096, true, entry);
        }
        else if (kind === 'mcp_tool_call' || kind === 'collab_tool_call') {
            if (item.tool)
                entry.text = safeText([item.server, item.tool].filter(Boolean).join('.'), 256);
            const args = item.arguments ?? item.prompt;
            if (args != null)
                entry.arguments = safeText(args, 2048, false, entry);
            if (kind === 'collab_tool_call')
                recordCollaboration(item, entry, agents);
            const result = item.result ?? item.agents_states ?? item.agent_statuses;
            if (result != null)
                entry.result = safeText(result, 2048, false, entry);
        }
        else if (kind === 'file_change' && Array.isArray(item.changes)) {
            entry.files = item.changes.slice(0, 20).map(change => {
                const raw = fields(change).path;
                const name = safeText(raw, 512);
                return { path: name, file_link: raw === name ? resolveWorkspaceFileLink(workspace, name) : null };
            });
            entry.truncated = item.changes.length > entry.files.length;
        }
        else {
            const value = item.text ?? item.query ?? item.summary ?? item.message ?? ev.text ?? ev.summary ?? ev.message ?? ev.error;
            if (value != null)
                entry.text = safeText(value, 4096, false, entry);
            else if (kind === 'turn')
                entry.text = event;
            if (kind === 'agent_message' && typeof item.text === 'string') {
                const { report } = parseExecutorReportText(item.text);
                if (report) {
                    const claims = (list) => list.slice(0, 5).map(c => ({
                        claim: safeText(c.claim, 384, false, entry), evidence: c.evidence && safeText(c.evidence, 192, false, entry),
                    }));
                    entry.report = { verified: false, status: report.status, blockers: claims(report.blockers), counter_evidence: claims(report.counter_evidence) };
                    if (report.review)
                        entry.report_counts = reviewCounts(report.review, report.blockers.length, report.counter_evidence.length);
                    entry.truncated ||= report.blockers.length > 5 || report.counter_evidence.length > 5;
                }
            }
        }
        if (item.error)
            entry.error = safeText(item.error, 2048, false, entry);
        // File references are never shortened into a different clickable URI.
        // Even deeply escaped paths and URIs must fit the per-item wire budget.
        while (entry.files?.length && Buffer.byteLength(JSON.stringify(entry)) > 16 * 1024) {
            entry.files.pop();
            entry.truncated = true;
        }
        timeline.set(key, entry);
    }
    for (const [index, a] of activities.entries()) {
        const verify = /^verify\[(\d+)\]:/.exec(a.label);
        if (!verify && a.kind !== 'phase')
            continue;
        const key = verify ? 'verify:' + verify[1] : 'phase:' + index;
        timeline.set(key, { key, kind: verify ? 'verify' : 'phase', text: a.label,
            status: a.status === 'started' ? 'running' : a.status, at: timeline.get(key)?.at ?? a.at });
    }
    for (const v of meta?.verify_results ?? []) {
        const key = 'verify:' + v.index;
        const command = safeText(redactArgv(v.argv).join(' '));
        timeline.set(key, { key, kind: 'verify', text: command, command, at: timeline.get(key)?.at ?? run.finished_at,
            status: v.exit_code === 0 && !v.timed_out ? 'completed' : 'failed', exit_code: v.exit_code,
            duration_ms: v.duration_ms, aggregated_output: safeText(v.output_excerpt, 4096, true) });
    }
    if (!meta?.verify_results?.length) {
        const verify = readTail(paths.verifyLogFile, 64 * 1024, 4096);
        if (verify.text)
            timeline.set('verify:log', { key: 'verify:log', kind: 'verify', text: 'verify.log',
                status: 'info', at: run.finished_at, aggregated_output: safeText(verify.text, 4096, true) });
    }
    // Anchor undated native records in trace order, without inventing timestamps.
    let lastTime = Date.parse(run.started_at);
    const ordered = Array.from(timeline.values(), entry => {
        if (entry.updated_at || entry.at)
            lastTime = Date.parse(entry.updated_at ?? entry.at);
        return { entry, time: lastTime };
    }).sort((a, b) => a.time - b.time);
    const entries = [];
    let bytes = 0;
    for (let i = ordered.length - 1; i >= 0 && entries.length < 120; i--) {
        const entry = ordered[i].entry;
        // Control characters can take six wire bytes per input byte. Rebound
        // the exceptional entry before accounting for it in the stream.
        if (Buffer.byteLength(JSON.stringify(entry)) > 16 * 1024) {
            entry.truncated = true;
            for (const field of ['text', 'command', 'arguments', 'error', 'result', 'aggregated_output']) {
                if (entry[field])
                    entry[field] = safeText(entry[field], 384, field === 'aggregated_output');
            }
            if (entry.report) {
                entry.report.blockers = entry.report.blockers.slice(0, 1);
                entry.report.counter_evidence = entry.report.counter_evidence.slice(0, 1);
            }
        }
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (bytes > 92 * 1024)
            break;
        entries.push(entry);
    }
    const stderr = readTail(paths.stderrFile, 64 * 1024, 4096);
    const stderr_tail = safeText(stderr.text, 4096, true);
    const omitted_count = ordered.length - entries.length;
    const full = trace.offset ? (telemetry ?? new RunTelemetryReader()).read(traceFile) : null;
    const subagents = full?.subagents ?? boundAgents(agents, 32, 8192);
    return { trust: 'untrusted_artifact_data', entries: entries.reverse(), subagents, usage: readTokenUsage(meta?.usage) ?? full?.usage ?? usage,
        active_subagents: full?.active_subagents ?? [...agents.values()].filter(agent => agent.active).length, omitted_count,
        truncated: Boolean(trace.offset || omitted_count || subagents.length < agents.size || entries.some(entry => entry.truncated)),
        stderr_tail, stderr_truncated: Boolean(stderr.offset || Buffer.byteLength(redactSensitiveText(stderr.text)) > 4096) };
}
