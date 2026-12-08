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

const Service = Provider.apiKey({ name: "Detached service", label: "Key" });

export const accounts = Accounts.declare({
  user: { service: Service },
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

Accounts.hooks(accounts, {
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
    yield* Detached.execute(
      { name: params.get("name") ?? "", member: params.get("member") ?? "" },
      { discard: true },
    );
    return HttpServerResponse.text("started");
  }),
);

export const app = Layer.mergeAll(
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
