import { Schema } from "effect";

/**
 * A workflow start was refused while retention removes the previous run under
 * the same key. Retry after cleanup. Effect's `execute` signature omits this
 * refusal. Narrow an unknown failure with `error instanceof WorkflowRunPruning`.
 */
export class WorkflowRunPruning extends Schema.TaggedError<WorkflowRunPruning>()(
  "WorkflowRunPruning",
  { workflow: Schema.String, executionId: Schema.String, message: Schema.String },
) {}
