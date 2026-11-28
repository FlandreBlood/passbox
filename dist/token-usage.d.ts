import type { TokenUsageSummary } from './types.js';
export declare function readTokenUsage(raw: unknown): TokenUsageSummary | undefined;
export declare function sumTokenUsage(values: Iterable<TokenUsageSummary | null | undefined>): TokenUsageSummary | undefined;
