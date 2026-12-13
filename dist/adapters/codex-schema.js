import fs from 'node:fs';
import { redactSensitiveText } from '../observability/redact.js';
/**
 * Strict JSON Schema compatible with OpenAI Structured Outputs (`--output-schema` in Codex CLI).
 * All objects specify `additionalProperties: false` and list every property in `required`.
 */
export const EXECUTOR_OUTPUT_JSON_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'blockers', 'counter_evidence'],
    properties: {
        status: {
            type: 'string',
            enum: ['completed', 'partial', 'blocked'],
        },
        blockers: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['claim', 'evidence'],
                properties: {
                    claim: { type: 'string' },
                    evidence: { type: ['string', 'null'] },
                },
            },
        },
        counter_evidence: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['claim', 'evidence'],
                properties: {
                    claim: { type: 'string' },
                    evidence: { type: ['string', 'null'] },
                },
            },
        },
    },
};
export const REVIEW_OUTPUT_JSON_SCHEMA = {
    ...EXECUTOR_OUTPUT_JSON_SCHEMA,
    required: [...EXECUTOR_OUTPUT_JSON_SCHEMA.required, 'findings', 'coverage', 'limitations'],
    properties: {
        ...EXECUTOR_OUTPUT_JSON_SCHEMA.properties,
        findings: EXECUTOR_OUTPUT_JSON_SCHEMA.properties.blockers,
        coverage: EXECUTOR_OUTPUT_JSON_SCHEMA.properties.blockers,
        limitations: EXECUTOR_OUTPUT_JSON_SCHEMA.properties.blockers,
    },
};
const verdicts = ['supported', 'contradicted', 'partial', 'insufficient'];
export const COMPARISON_OUTPUT_JSON_SCHEMA = {
    ...REVIEW_OUTPUT_JSON_SCHEMA,
    required: [...REVIEW_OUTPUT_JSON_SCHEMA.required, 'assessments'],
    properties: {
        ...REVIEW_OUTPUT_JSON_SCHEMA.properties,
        assessments: { type: 'array', items: {
                type: 'object', additionalProperties: false, required: ['target', 'verdict', 'claim', 'evidence'],
                properties: { ...EXECUTOR_OUTPUT_JSON_SCHEMA.properties.blockers.items.properties,
                    target: { type: 'string' }, verdict: { type: 'string', enum: verdicts } },
            } },
    },
};
function normalizeClaimItems(raw) {
    if (!Array.isArray(raw))
        return null;
    const out = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object')
            return null;
        const rec = entry;
        if (typeof rec.claim !== 'string')
            return null;
        const claim = redactSensitiveText(rec.claim.trim());
        if (!claim)
            continue;
        const evidence = typeof rec.evidence === 'string' && rec.evidence.trim()
            ? redactSensitiveText(rec.evidence.trim())
            : null;
        out.push({ claim, evidence });
    }
    return out;
}
export function parseExecutorReportText(rawText) {
    const trimmed = (rawText ?? '').trim();
    if (!trimmed) {
        return { reportedStatus: 'missing', report: null };
    }
    let candidate = trimmed;
    // Unwrap accidental markdown code fences if a mock or model wrapped JSON
    const fenceMatch = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(candidate);
    if (fenceMatch) {
        candidate = fenceMatch[1].trim();
    }
    let parsed;
    try {
        parsed = JSON.parse(candidate);
    }
    catch {
        return { reportedStatus: 'invalid', report: null };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { reportedStatus: 'invalid', report: null };
    }
    const obj = parsed;
    if (obj.status !== 'completed' && obj.status !== 'partial' && obj.status !== 'blocked') {
        return { reportedStatus: 'invalid', report: null };
    }
    const blockers = normalizeClaimItems(obj.blockers === undefined ? [] : obj.blockers);
    const counterEvidence = normalizeClaimItems(obj.counter_evidence === undefined ? [] : obj.counter_evidence);
    if (blockers === null || counterEvidence === null) {
        return { reportedStatus: 'invalid', report: null };
    }
    const hasReview = ['findings', 'coverage', 'limitations', 'assessments'].some(k => k in obj);
    const assessments = [];
    if ('assessments' in obj) {
        if (!Array.isArray(obj.assessments))
            return { reportedStatus: 'invalid', report: null };
        for (const row of obj.assessments) {
            const item = normalizeClaimItems([row])?.[0];
            if (!item || typeof row.target !== 'string' || !/^[FCB][1-9]\d{0,8}$/.test(row.target) || !verdicts.includes(row.verdict)) {
                return { reportedStatus: 'invalid', report: null };
            }
            assessments.push({ ...item, target: row.target, verdict: row.verdict });
        }
    }
    const findings = normalizeClaimItems(obj.findings === undefined ? [] : obj.findings);
    const coverage = normalizeClaimItems(obj.coverage === undefined ? [] : obj.coverage);
    const limitations = normalizeClaimItems(obj.limitations === undefined ? [] : obj.limitations);
    if (!findings || !coverage || !limitations)
        return { reportedStatus: 'invalid', report: null };
    return {
        reportedStatus: obj.status,
        report: {
            ...(hasReview ? { review: { findings, coverage, limitations, ...('assessments' in obj && { assessments }) } } : {}),
            status: obj.status,
            blockers,
            counter_evidence: counterEvidence,
        },
    };
}
export function readAndParseExecutorReport(lastMessageFilePath, fallbackAgentMessage) {
    if (lastMessageFilePath && fs.existsSync(lastMessageFilePath)) {
        try {
            const fileText = fs.readFileSync(lastMessageFilePath, 'utf8');
            if (fileText.trim()) {
                return parseExecutorReportText(fileText);
            }
        }
        catch { }
    }
    return parseExecutorReportText(fallbackAgentMessage);
}
