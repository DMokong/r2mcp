/**
 * Why a model did not finish a reply, and a per-run tally for run summaries.
 * Kept outside src/providers/ because src/entities/types.ts uses it and the
 * remote profile, which must not reach the providers, loads that file.
 */
export type CompletionFailure = 'truncated' | 'refused' | 'schema_enforcement_failed';

export type CompletionFailureCounts = Record<CompletionFailure, number>;

export function noCompletionFailures(): CompletionFailureCounts {
  return { truncated: 0, refused: 0, schema_enforcement_failed: 0 };
}
