export const SUMMARY_BUDGET_FAILURE =
  'The retained conversation and required references leave no safe summary budget.';
export const SUMMARY_INPUT_FAILURE =
  'The conversation could not be split into summary requests that fit the model.';
export const SUMMARY_GENERATION_LIMIT =
  'Summary generation failed (length); the previous context is preserved.';
export const SUMMARY_SIZE_FAILURE =
  'Two complete summaries exceeded the safe size target; the previous context is preserved.';
export const TOOL_RESULT_SPACE_FAILURE =
  'A large tool result could not be saved for conversation recovery.';
export const MODEL_INPUT_FAILURE =
  'The model input exceeds the context window before generation. Context must be summarized before another request can be sent.';

export function isConversationCapacityError(message: string | undefined): boolean {
  return (
    message === SUMMARY_BUDGET_FAILURE ||
    message === SUMMARY_INPUT_FAILURE ||
    message === SUMMARY_GENERATION_LIMIT ||
    message === SUMMARY_SIZE_FAILURE ||
    message === TOOL_RESULT_SPACE_FAILURE ||
    message === MODEL_INPUT_FAILURE
  );
}
