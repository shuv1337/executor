import { Schema } from "effect";
import { RecordedMessage } from "@executor-js/utils/recorded-message";
import { NetworkFailure, networkFailure } from "@executor-js/sdk/workerd";

export class AppEgressFailed extends Schema.TaggedError<AppEgressFailed>()("AppEgressFailed", {
  stage: Schema.Literals(["send", "outbound"]),
<<<<<<< HEAD
  /** A known failure of the platform's network, matched from the rejection's message. */
  failure: NetworkFailure,
=======
  failure: Schema.Literals(["connection_lost", "internal", "subrequest_limit", "other"]),
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
}) {
  override get message() {
    return this.stage === "send"
      ? `Executor's app network could not send an app's request (${this.failure}).`
      : `Executor's app outbound failed while handling an app's request (${this.failure}).`;
  }
  get [RecordedMessage]() {
    return this.message;
  }
}

<<<<<<< HEAD
/** The fixed category of a rejection, shared with the app's own `NetworkUnreachable`. */
export const egressFailure = (stage: AppEgressFailed["stage"], error: unknown) =>
  new AppEgressFailed({ stage, failure: networkFailure(error).failure });
=======
export const egressFailure = (stage: AppEgressFailed["stage"], error: unknown) => {
  const message = error instanceof Error ? error.message : "";
  return new AppEgressFailed({
    stage,
    failure: /^network connection lost/i.test(message)
      ? "connection_lost"
      : /^internal error/i.test(message)
        ? "internal"
        : /too many subrequests/i.test(message)
          ? "subrequest_limit"
          : "other",
  });
};
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
