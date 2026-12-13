import type { BoundInput, ReviewHandoff } from '../types.js';
/** Build one redacted, revision-scoped attachment. Never include earlier prompts, traces or nested dependencies. */
export declare function reviewMaterial(ref: BoundInput): {
    text: string;
    handoff: ReviewHandoff;
    attachment?: string;
};
