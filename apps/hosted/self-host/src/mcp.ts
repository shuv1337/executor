import { appsPlatformOn } from "@executor-js/sdk/core";
import {
  CallStateCache,
  type CallState,
  ConcurrentStatements,
  StatementBatch,
  authenticatedMcp,
  browserMcpRequest,
  hostedMcpApproval,
  dispatchHostedMcp,
  makeHostedMcp,
  mcpSessionKey,
} from "@executor-js/hosted-server";
import {
  McpLimits,
  defaultMcpLimits,
  callerMcpStorage,
  discardMcpSessions,
  mcpInteractionStore,
  mcpSessionStore,
} from "@executor-js/mcp";
import { PgliteClient } from "@effect/sql-pglite";
import {
  Clock,
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Schedule,
  Schema,
  Scope,
} from "effect";
import { McpSchema } from "effect/ai";
import { HttpServerResponse } from "effect/http";
import { mcpClientLimits } from "./contracts/config.ts";
import { SelfHostMcpStorage } from "./contracts/mcp-storage.ts";

const maxSessions = 256;
<<<<<<< HEAD
/** Every client that could make room owns work: a request in flight or a paused program. */
=======
const idleMillis = Duration.toMillis(Duration.minutes(30));

>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
class McpClientsFull extends Schema.TaggedError<McpClientsFull>()("McpClientsFull", {}) {}

export const selfHostMcp = Effect.gen(function* () {
<<<<<<< HEAD
  const storage = yield* SelfHostMcpStorage;
  const clock = yield* Clock.Clock;
  const idleMillis = yield* Config.schema(
    Schema.Int.check(Schema.isGreaterThan(0)),
    "EXECUTOR_MCP_SESSION_IDLE_MS",
  ).pipe(Config.withDefault(30 * 60_000));
  // Decoded as McpLimits, so a budget that is not a positive integer stops startup.
=======
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
  const limits = yield* Schema.decodeUnknownEffect(McpLimits)({
    ...defaultMcpLimits,
    timeoutMs: yield* Config.Number("EXECUTOR_MCP_TIMEOUT_MS").pipe(
      Config.withDefault(defaultMcpLimits.timeoutMs),
    ),
    maxSteps: yield* Config.Number("EXECUTOR_MCP_MAX_STEPS").pipe(
      Config.withDefault(defaultMcpLimits.maxSteps),
    ),
  });
  const bound = yield* mcpClientLimits;
<<<<<<< HEAD
  // Each client keeps what its callers' last tool calls read (CallStateCache).
  const build = (key: string) => {
    const records = callerMcpStorage(storage, key);
    return Effect.map(
      makeHostedMcp(
        undefined,
        limits,
        mcpSessionStore(records),
        mcpInteractionStore(records, () => clock.currentTimeMillisUnsafe()),
        maxSessions,
      ),
      (handler) => ({ ...handler, calls: new Map<string, CallState>() }),
    );
  };
  type Handler = Effect.Success<ReturnType<typeof build>>;
  // A handler outlives the request that opened it, so it is built in the server's context.
  const context =
    yield* Effect.context<Exclude<Effect.Services<ReturnType<typeof build>>, Scope.Scope>>();
=======
  const appsHost = yield* appsPlatformOn;
  const build = Effect.map(
    makeHostedMcp(appsHost, undefined, limits, undefined, undefined, maxSessions),
    (handler) => ({ ...handler, calls: new Map<string, CallState>() }),
  );
  type Handler = Effect.Success<typeof build>;
  const context = yield* Effect.context<Exclude<Effect.Services<typeof build>, Scope.Scope>>();
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
  const server = yield* Effect.scope;

  interface Client {
    readonly user: string;
    readonly scope: Scope.Closeable;
    readonly ready: Deferred.Deferred<Handler>;
    handler: Handler | undefined;
    requests: number;
    idleSince: number;
  }
  const clients = new Map<string, Client>();
  const ownsWork = (client: Client) =>
    client.requests > 0 || client.handler === undefined || client.handler.programs() > 0;
  const forget = (key: string, client: Client) => {
    clients.delete(key);
    Scope.close(client.scope, Exit.void).pipe(Effect.runForkWith(context), Fiber.runIn(server));
  };
  const forgetIdle = (user?: string) => {
    for (const [key, client] of clients) {
      if ((user === undefined || client.user === user) && !ownsWork(client)) {
        // Capacity eviction requires reinitialization. Idle expiry and a restart only
        // discard the in-memory handler, so those cases can still restore the session.
        try {
          discardMcpSessions(callerMcpStorage(storage, key));
        } catch {
          Effect.logWarning("Could not discard MCP sessions on client eviction").pipe(
            Effect.runForkWith(context),
            Fiber.runIn(server),
          );
        }
        forget(key, client);
        return true;
      }
    }
    return false;
  };
  const makeRoom = (user: string) => {
    let held = 0;
    for (const client of clients.values()) if (client.user === user) held++;
    if (held >= bound.perUser) return forgetIdle(user);
    return clients.size < bound.total || forgetIdle();
  };
  const open = (key: string, user: string) => {
    const client: Client = {
      user,
      scope: Scope.forkUnsafe(server),
      ready: Deferred.makeUnsafe(),
      handler: undefined,
      requests: 0,
      idleSince: clock.currentTimeMillisUnsafe(),
    };
    clients.set(key, client);
    build(key)
      .pipe(
        Effect.runForkWith(Context.add(context, Scope.Scope, client.scope)),
        Fiber.runIn(client.scope),
      )
      .addObserver((exit) => {
        if (Exit.isSuccess(exit)) client.handler = exit.value;
        else if (clients.get(key) === client) forget(key, client);
        Deferred.doneUnsafe(client.ready, exit);
      });
    return client;
  };
  const handlerFor = (key: string, user: string) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        let client = clients.get(key);
        if (client === undefined) {
          if (!makeRoom(user)) return Effect.fail(new McpClientsFull());
          client = open(key, user);
        } else {
          clients.delete(key);
          clients.set(key, client);
        }
        const held = client;
        held.requests++;
        return Effect.addFinalizer(() =>
          Effect.sync(() => {
            held.requests--;
            held.idleSince = clock.currentTimeMillisUnsafe();
            if (clients.get(key) === held) {
              clients.delete(key);
              clients.set(key, held);
            }
          }),
        ).pipe(Effect.andThen(restore(Deferred.await(held.ready))));
      }),
    );
  yield* Effect.sync(() => {
    const now = clock.currentTimeMillisUnsafe();
    for (const [key, client] of clients)
      if (!ownsWork(client) && now - client.idleSince >= idleMillis) forget(key, client);
  }).pipe(
    Effect.repeat(Schedule.spaced(Duration.millis(Math.min(60_000, idleMillis)))),
    Effect.forkScoped,
  );
  const http = authenticatedMcp((access, address) =>
    Effect.gen(function* () {
      const handler = yield* handlerFor(mcpSessionKey(access), access.userId);
      return yield* dispatchHostedMcp(access, address, handler.http, appsHost).pipe(
        Effect.provideService(ConcurrentStatements, { group: (effect) => effect }),
        Effect.provideService(StatementBatch, (leaves, { outside }) =>
          PgliteClient.pipelined(leaves, { outside, begin: "ISOLATION LEVEL REPEATABLE READ" }),
        ),
        Effect.provideService(CallStateCache, handler.calls),
      );
    }).pipe(
      Effect.catchTag("McpClientsFull", () =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: McpSchema.RESOURCE_EXHAUSTED_ERROR_CODE,
                message:
                  "Too many MCP clients in use: every client this server keeps for you, or for everyone, is running a request or holds a paused program. Retry when one of them finishes.",
              },
            },
            { status: 503, headers: { "retry-after": "1" } },
          ),
        ),
      ),
    ),
  );
  const approvals = browserMcpRequest((access, address, issuer) =>
    Effect.gen(function* () {
      const host = yield* handlerFor(mcpSessionKey(access), access.userId);
      return yield* hostedMcpApproval(host.approvals, access, address, issuer);
    }).pipe(
      Effect.catchTag("McpClientsFull", () =>
        Effect.succeed(HttpServerResponse.empty({ status: 503, headers: { "retry-after": "1" } })),
      ),
    ),
  );
  return { http, approvals };
});
