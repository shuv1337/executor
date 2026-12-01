import { Schema } from "effect";
import { RecordedMessage } from "@executor-js/utils/recorded-message";
import { NetworkFailure, networkFailure } from "@executor-js/sdk/workerd";

export class AppEgressFailed extends Schema.TaggedError<AppEgressFailed>()("AppEgressFailed", {
  stage: Schema.Literals(["send", "outbound"]),
  /** A known failure of the platform's network, matched from the rejection's message. */
  failure: NetworkFailure,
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

/** The fixed category of a rejection, shared with the app's own `NetworkUnreachable`. */
export const egressFailure = (stage: AppEgressFailed["stage"], error: unknown) =>
  new AppEgressFailed({ stage, failure: networkFailure(error).failure });
