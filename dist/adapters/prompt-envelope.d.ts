import type { TaskContract, TaskLineage } from '../types.js';
export declare function buildInitialDelegationPrompt(params: {
    objective: string;
    contract: TaskContract;
    resetInstruction?: string;
    existingChangedFiles?: string[];
} & TaskLineage): string;
export declare function buildResumeSteerPrompt(instruction: string): string;
