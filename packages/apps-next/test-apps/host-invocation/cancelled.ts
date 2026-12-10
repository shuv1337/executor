/**
 * Not one of the example apps: the platform's own check that a workflow the app cancels ends its
 * host binding at once, while one that only suspends keeps it for the attempt that resumes it.
 */
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { DurableClock, Workflow } from "effect/workflow";
import { Host } from "../../src/internal/host.ts";

const Waiter = Workflow.make("Waiter", {
  payload: { name: Schema.String },
  idempotencyKey: ({ name }) => name,
});

const WaiterLive = Waiter.toLayer(() => DurableClock.sleep({ name: "wait", duration: "1 hour" }));

const named = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => new URL(request.url, "http://app").searchParams.get("name") ?? "",
);

const Start = HttpRouter.add(
  "POST",
  "/start",
  Effect.gen(function* () {
    yield* Waiter.execute({ name: yield* named }, { discard: true });
    return HttpServerResponse.text("started");
  }),
);

const Cancel = HttpRouter.add(
  "POST",
  "/cancel",
  Effect.gen(function* () {
    yield* Waiter.interrupt(yield* Waiter.executionId({ name: yield* named }));
    return HttpServerResponse.text("cancelled");
  }),
);

/** Whether the host would still mint an attempt's invocation for the run: "ok", or its refusal. */
const Lease = HttpRouter.add(
  "GET",
  "/lease",
  Effect.gen(function* () {
    const accounts = (yield* Host).capabilities?.accounts;
    if (accounts?.beginRun === undefined || accounts.endRun === undefined)
      return HttpServerResponse.text("no host");
    const run = {
      kind: "workflow",
      workflow: Waiter._tag,
      executionId: yield* Waiter.executionId({ name: yield* named }),
    } as const;
    const begun = yield* Effect.promise(async () => accounts.beginRun!(run, null));
    if (!begun.ok) return HttpServerResponse.text(begun.error.message);
    yield* Effect.promise(async () => accounts.endRun!(begun.value.invocation));
    return HttpServerResponse.text("ok");
  }),
);

export const app = Layer.mergeAll(WaiterLive, Start, Cancel, Lease);
