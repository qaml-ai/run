/**
 * Prefixes of synthetic user inputs camelRun appends to continue a run (length limit continuations, structured-output
 * finalization, schema corrections, outcome grader revisions). Kept in a leaf module so every grader and stream helper
 * can step over or recognize them without import cycles.
 */
export const LENGTH_CONTINUATION_MARKER = "[output limit]";
export const STRUCTURED_OUTPUT_MARKER = "[structured output]";
export const CORRECTION_MARKER = "[output grader]";
export const OUTCOME_MARKER = "[outcome grader]";
