/**
 * Prefix of the user input camelRun appends when a model response ended at its output token limit with nothing to show
 * (`length-guard.ts`). A module of its own so the graders, which count their own inputs, can step over it without an
 * import cycle.
 */
export const LENGTH_CONTINUATION_MARKER = "[output limit]";
