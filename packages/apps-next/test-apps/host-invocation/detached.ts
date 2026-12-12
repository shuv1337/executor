/**
 * Not one of the example apps: the platform's own check that a workflow keeps the host-verified
 * account access of the call that started it after that call has answered, whether it was started
 * detached or awaited, from a tool, a route or a link hook, or as another workflow's child, and
 * that work the app forks off on its own does not.
 */
import { Accounts, Provider } from "apps";
import { Effect, Layer, Redacted, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";
import { accountInvocation, Host, HostInvocation } from "../../src/internal/host.ts";

const Service = Provider.apiKey({ name: "Detached service", label: "Key" });

export const accounts = Accounts.declare({
  user: { service: Service, mail: Provider.many(Service) },
  app: { shared: Provider.apiKey({ name: "Detached shared service", label: "Key" }) },
});

export const Checked = Schema.Struct({ token: Schema.String, rejection: Schema.String });
export const Probe = Schema.Struct({ member: Checked, shared: Checked });
export type Probe = typeof Probe.Type;

interface Signal<A> {
  readonly done: Promise<A>;
  readonly resolve: (value: A) => void;
}

const signal = <A>(signals: Map<string, Signal<A>>, name: string): Signal<A> => {
  let found = signals.get(name);
  if (found === undefined) {
    let resolve: (value: A) => void = () => {};
    const done = new Promise<A>((settle) => {
      resolve = settle;
    });
    found = { done, resolve };
    signals.set(name, found);
  }
  return found;
};

const gates = new Map<string, Signal<void>>();
const results = new Map<string, Signal<Probe>>();

/** Let the probe named `name` go on: until then it waits, after the call that started it ended. */
export const openGate = (name: string) => signal(gates, name).resolve();

/** What the probe named `name` saw, once it has looked. */
export const probed = (name: string) => signal(results, name).done;

/** Forget every gate and result, so each test starts with none. */
export const resetProbes = () => {
  gates.clear();
  results.clear();
};

const outcome = <E extends { readonly _tag: string; readonly message?: string }>(
  effect: Effect.Effect<unknown, E>,
) =>
  Effect.match(effect, {
    onFailure: (error) => `${error._tag}: ${error.message ?? ""}`,
    onSuccess: () => "ok",
  });

const check = (account: Accounts.Account) =>
  Effect.all({
    token: outcome(account.accessToken),
    rejection: outcome(account.reportRejected(Redacted.make("a previously issued token"))),
  });

const probe = (name: string, member: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => signal(gates, name).done);
    const result: Probe = {
      member: yield* check(yield* accounts.user.service.of(member)),
      shared: yield* check(yield* accounts.app.shared),
    };
    signal(results, name).resolve(result);
    return result;
  });

const Payload = { name: Schema.String, member: Schema.String };

const Detached = Workflow.make("Detached", {
  payload: Payload,
  success: Probe,
  idempotencyKey: ({ name }) => name,
});

const Parent = Workflow.make("Parent", {
  payload: Payload,
  idempotencyKey: ({ name }) => name,
});

const DetachedLive = Detached.toLayer(({ name, member }) =>
  Activity.make({ name: "probe", success: Probe, execute: probe(name, member) }),
);

const ParentLive = Parent.toLayer(({ name, member }) =>
  Effect.asVoid(Detached.execute({ name: `${name}/child`, member }, { discard: true })),
);

const run = { kind: "workflow", workflow: Detached._tag, executionId: "ended" } as const;

const inRun = () =>
  Effect.provideService(
    WorkflowEngine.WorkflowInstance,
    WorkflowEngine.WorkflowInstance.initial(Detached, run.executionId),
  );

Accounts.hooks<HttpClient.HttpClient | WorkflowEngine.WorkflowEngine>(accounts, {
  onUnlink: () => probe("background", "u2").pipe(inRun(), Effect.asVoid),
  onLink: (event) =>
    event.account.owner.kind === "user"
      ? Effect.asVoid(
          Parent.execute(
            { name: `linked/${event.account.owner.userId}`, member: event.account.owner.userId },
            { discard: true },
          ),
        )
      : Effect.void,
});

const Start = Tool.make("start", {
  parameters: Schema.Struct({ name: Schema.String, member: Schema.String, wait: Schema.Boolean }),
  success: Schema.NullOr(Probe),
  dependencies: [WorkflowEngine.WorkflowEngine],
});

const Fork = Tool.make("fork", {
  parameters: Schema.Struct({ name: Schema.String, member: Schema.String }),
  success: Schema.String,
  dependencies: [HttpClient.HttpClient],
});

const Tools = Toolkit.make(Start, Fork);

const ToolsLive = Tools.toLayer({
  start: ({ name, member, wait }) =>
    wait
      ? Detached.execute({ name, member }).pipe(Effect.orDie)
      : Effect.as(Detached.execute({ name, member }, { discard: true }), null),
  fork: ({ name, member }) => Effect.as(Effect.forkDetach(probe(name, member)), "forked"),
});

const Route = HttpRouter.add(
  "POST",
  "/start",
  Effect.gen(function* () {
    const params = new URL((yield* HttpServerRequest.HttpServerRequest).url, "http://app")
      .searchParams;
    const payload = { name: params.get("name") ?? "", member: params.get("member") ?? "" };
    if (params.has("child")) yield* Parent.execute(payload, { discard: true });
    else yield* Detached.execute(payload, { discard: true });
    return HttpServerResponse.text("started");
  }),
);

const Mail = HttpRouter.add(
  "GET",
  "/mail",
  Effect.gen(function* () {
    const linked = yield* accounts.user.mail.of("u1").pipe(Effect.orDie);
    const checked = yield* Effect.forEach(linked, (account) =>
      Effect.map(check(account), (result) => ({ id: account.id, ...result })),
    );
    return HttpServerResponse.jsonUnsafe(checked);
  }),
);

const ForkFromRequest = HttpRouter.add(
  "GET",
  "/body",
  Effect.gen(function* () {
    const params = new URL((yield* HttpServerRequest.HttpServerRequest).url, "http://app")
      .searchParams;
    const name = params.get("name") ?? "body";
    yield* Effect.forkDetach(probe(name, "u1"));
    if (params.has("empty")) return HttpServerResponse.empty();
    if (params.has("error"))
      return HttpServerResponse.raw(
        new ReadableStream({
          async pull(controller) {
            await signal(gates, "error").done;
            controller.error(new Error("body failed"));
          },
        }),
      );
    return HttpServerResponse.text("body");
  }),
);

const Bind = HttpRouter.add(
  "POST",
  "/bind",
  Effect.gen(function* () {
    const host = (yield* Host).capabilities?.accounts;
    const call = yield* accountInvocation;
    if (!host?.bindWorkflow || call === null) return HttpServerResponse.text("no host");
    return HttpServerResponse.jsonUnsafe(
      yield* Effect.promise(() => host.bindWorkflow!(run, call)),
    );
  }),
);

const Ended = HttpRouter.add(
  "GET",
  "/ended",
  Effect.gen(function* () {
    const host = (yield* Host).capabilities?.accounts;
    const call = yield* accountInvocation;
    if (!host?.bindWorkflow || !host.beginRun || !host.endRun || call === null)
      return HttpServerResponse.text("no host");
    const bound = yield* Effect.promise(() => host.bindWorkflow!(run, call));
    if (!bound.ok) return HttpServerResponse.text(bound.error.message);
    const begun = yield* Effect.promise(() => host.beginRun!(run, null));
    if (!begun.ok) return HttpServerResponse.text(begun.error.message);
    const lease = begun.value.invocation;
    yield* Effect.promise(() => host.endRun!(lease, { terminal: true }));
    const as = (invocation: string) =>
      Effect.flatMap(accounts.user.service.of("u1"), check).pipe(
        inRun(),
        Effect.provideService(HostInvocation, invocation),
      );
    return HttpServerResponse.jsonUnsafe({
      background: yield* as(lease),
      foreground: yield* as(call),
    });
  }),
);

export const app = Layer.mergeAll(
  Mail,
  ForkFromRequest,
  Bind,
  Ended,
  DetachedLive,
  ParentLive,
  Route,
  McpServer.toolkit(Tools).pipe(
    Layer.provide(ToolsLive),
    Layer.provide(
      McpServer.layerHttpRequestScoped({
        name: "detached",
        version: "1.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28],
      }),
    ),
  ),
);
