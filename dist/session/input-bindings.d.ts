import type { BoundInput, TaskIntent, TaskRecord } from '../types.js';
import { ArchiveStore } from '../observability/index.js';
export declare const DEFAULT_RUN_MS = 1800000;
export declare function readIdentifier(raw: unknown, label: string): string;
export declare function readIntent(value: unknown): TaskIntent | undefined;
export declare function bindInputs(archive: ArchiveStore, raw: unknown, intent: TaskIntent | undefined, repo: string, taskId?: string, task?: TaskRecord): BoundInput[];
export declare function checkRunInputs(inputs: BoundInput[], tree: string, revision: number, expected?: number): void;
