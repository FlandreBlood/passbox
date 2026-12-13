import type { Assessment, InputStatus, ReviewHandoff, RevisionMetadata, RunRecord, TaskRecord } from './types.js';
/** Structural accounting only. A cited claim is still unverified. Ambiguous duplicates never close a gap. */
export declare function summarizeAssessment(ref: ReviewHandoff | undefined, items?: Assessment[]): ReviewHandoff | undefined;
/** Compare the tree consumed by a run to the latest *published* upstream revision.
 * Never infer approval or coverage from a tree match. Legacy records are best-effort. */
export declare function describeInputs(task: TaskRecord, run: Pick<RunRecord, 'inputs' | 'started_at' | 'pre_run_tree_oid'>, lookup: (id: string) => TaskRecord | undefined, readMeta: (id: string, rev: number) => RevisionMetadata | undefined): InputStatus[];
