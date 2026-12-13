export type { BoardFileLink } from '../types.js';
import type { BoardFileLink } from '../types.js';
export declare function resolveWorkspaceFileLink(workspace: string, filename: string): BoardFileLink | null;
export declare function resolveEvidenceLinks(workspace: string, evidence: string, visibleLength: number): {
    start: number;
    end: number;
    link: BoardFileLink;
}[];
export declare function resolveEvidenceFileLink(workspace: string, evidence: string | null | undefined): BoardFileLink | null;
