export type { BoardFileLink } from '../types.js';
import type { BoardFileLink } from '../types.js';
export declare function resolveWorkspaceFileLink(workspace: string, filename: string): BoardFileLink | null;
export declare function resolveEvidenceFileLink(workspace: string, evidence: string | null | undefined): BoardFileLink | null;
