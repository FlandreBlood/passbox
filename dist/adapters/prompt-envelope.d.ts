import type { BoundInput, TaskContract, TaskLineage } from '../types.js';
type Brief = TaskLineage & {
    inputs?: BoundInput[];
};
export declare function buildInitialDelegationPrompt(params: {
    objective: string;
    contract: TaskContract;
    resetInstruction?: string;
    existingChangedFiles?: string[];
} & Brief): string;
export declare function buildResumeSteerPrompt(instruction: string, context?: Brief): string;
export {};
