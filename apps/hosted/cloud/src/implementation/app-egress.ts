import { NetworkUnreachable, networkUnreachableResponse } from "@executor-js/sdk/workerd";
import { RecordedMessage } from "@executor-js/utils/recorded-message";
import { NetworkFailure, networkFailure } from "@executor-js/sdk/workerd";
import { Effect, Schema } from "effect";

export class AppEgressFailed extends Schema.TaggedError<AppEgressFailed>()("AppEgressFailed", {
  stage: Schema.Literals(["send", "outbound"]),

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

export const egressFailure = (stage: AppEgressFailed["stage"], error: unknown) =>
  new AppEgressFailed({ stage, failure: networkFailure(error).failure });

const callerCancelled = 499;

export const answerFor = <E, R>(
  caller: AbortSignal,
  fetch: () => Promise<Response>,
  report: (failure: AppEgressFailed) => Effect.Effect<void, E, R>,
) =>
  Effect.tryPromise({ try: fetch, catch: (error) => egressFailure("outbound", error) }).pipe(
    Effect.catch((failure) =>
      caller.aborted
        ? Effect.succeed(new Response(null, { status: callerCancelled }))
        : report(failure).pipe(Effect.as(networkUnreachableResponse(new NetworkUnreachable()))),
    ),
  );
