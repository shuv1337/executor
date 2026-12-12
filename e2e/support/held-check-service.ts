import { createServer } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Deferred, Effect, Layer, Queue } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

export const heldCheckService = Effect.gen(function* () {
  const state = { status: 200, held: undefined as Deferred.Deferred<void> | undefined, waiting: 0 };
  let heldUse: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | undefined;
  const checks: Array<{ readonly app: string; readonly account: string }> = [];
  const nextAnswers: number[] = [];
  const hooks = yield* Queue.unbounded<{ name: string; externalId: string | null }>();
  let preflights = 0;
  const check = HttpRouter.add(
    "GET",
    "/check",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const query = new URL(request.url, "http://check.internal").searchParams;
      const account = query.get("account") ?? "";
      const answered = account === "" ? 200 : (nextAnswers.shift() ?? state.status);
      if (account === "") preflights++;
      else {
        checks.push({ app: query.get("app") ?? "", account });
        if (state.held !== undefined) {
          state.waiting += 1;
          yield* Deferred.await(state.held);
        }
      }
      return HttpServerResponse.jsonUnsafe({ answered });
    }),
  );
  const services = yield* Layer.build(
    HttpRouter.serve(
      Layer.mergeAll(
        check,
        HttpRouter.add(
          "GET",
          "/hook",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const query = new URL(request.url, "http://check.internal").searchParams;
            yield* Queue.offer(hooks, {
              name: query.get("name") ?? "",
              externalId: query.get("externalId"),
            });
            return HttpServerResponse.empty({ status: 200 });
          }),
        ),
        HttpRouter.add(
          "GET",
          "/use",
          Effect.gen(function* () {
            const status = state.status;
            const hold = heldUse;
            if (hold !== undefined) {
              heldUse = undefined;
              yield* Deferred.succeed(hold.entered, undefined);
              yield* Deferred.await(hold.release);
            }
            return HttpServerResponse.empty({ status });
          }),
        ),
      ),
      { disableLogger: true, disableListenLog: true },
    ).pipe(Layer.provideMerge(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }))),
  );
  const server = yield* HttpServer.HttpServer.pipe(Effect.provideContext(services));
  if (!("port" in server.address))
    return yield* Effect.die("The check fixture needs a TCP listener");
  const release = Effect.suspend(() => {
    const held = state.held;
    state.held = undefined;
    return held === undefined ? Effect.void : Deferred.succeed(held, undefined);
  });
  yield* Effect.addFinalizer(() => release);
  return {
    origin: `http://127.0.0.1:${server.address.port}`,
    answerNext: (status: number) => Effect.sync(() => nextAnswers.push(status)),
    answers: (status: number) =>
      Effect.sync(() => {
        state.status = status;
      }),
    checks: Effect.sync(() => [...checks]),
    preflights: Effect.sync(() => preflights),
    nextHook: Queue.take(hooks),
    holdUse: Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const resume = Deferred.succeed(release, undefined);
      heldUse = { entered, release };
      yield* Effect.addFinalizer(() => resume);
      return { entered: Deferred.await(entered), release: resume };
    }),
    waiting: Effect.sync(() => state.waiting),
    hold: Effect.gen(function* () {
      state.held = yield* Deferred.make<void>();
    }),
    release,
  };
});
