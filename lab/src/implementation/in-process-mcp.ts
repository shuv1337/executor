import { Clock, Deferred, Effect, Fiber, Schema } from "effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { McpOptions } from "../../../packages/mcp/src/index.ts";

const reply = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      isError: Schema.optional(Schema.Boolean),
      content: Schema.Array(Schema.Unknown),
      structuredContent: Schema.optional(Schema.Unknown),
    }),
  }),
);

const listing = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
      nextCursor: Schema.optional(Schema.String),
    }),
  }),
);

export const inProcessMcp = (
  {
    clientName = "executor-lab",
    withRequestScope = (effect) => effect,
    ...options
  }: Pick<
    McpOptions,
    | "backend"
    | "beforeExecute"
    | "allowPendingSummaries"
    | "interactions"
    | "toolMode"
    | "eventStreams"
    | "browser"
  > & {
    readonly clientName?: string;
    readonly withRequestScope?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  },
  mode: "model" | "browser" = "model",
) =>
  Effect.gen(function* () {
    const { makeMcp, defaultMcpLimits } = yield* Effect.promise(
      () => import("../../../packages/mcp/src/index.ts"),
    );
    const host = yield* makeMcp({
      ...options,
      caller: Effect.succeed("agent"),
      mode: Effect.succeed(mode),
      toolMode: options.toolMode ?? Effect.succeed("legacy"),
      browser: options.browser ?? {
        pollMs: 0,
        url: () => Effect.succeed("https://example.test/approve"),
      },
      instructions: "Executor lab",
      limits: defaultMcpLimits,
      annotateSkillRead: () => Effect.void,
    });
    const protocolVersion = "2025-06-18";
    let session: string | undefined;
    let id = 0;
    const exchange = <A>(
      body: object,
      headers: Readonly<Record<string, string>>,
      read: (web: Response) => Effect.Effect<A>,
    ) =>
      Effect.gen(function* () {
        const request = HttpServerRequest.fromWeb(
          new Request("http://mcp.test/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...headers,
            },
            body: JSON.stringify({ jsonrpc: "2.0", ...body }),
          }),
        );
        const answered = yield* Deferred.make<A>();
        yield* HttpEffect.toHandled(host.http, (_request, response) =>
          Effect.gen(function* () {
            const web = HttpServerResponse.toWeb(response, {
              context: yield* Effect.context<never>(),
            });
            yield* Deferred.succeed(answered, yield* read(web));
          }),
        ).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          withRequestScope,
        );
        return yield* Deferred.await(answered);
      });
    const send = (body: object, headers: Readonly<Record<string, string>>) =>
      exchange(body, headers, (web) =>
        Effect.gen(function* () {
          session = web.headers.get("mcp-session-id") ?? session;
          const text = yield* Effect.promise(() => web.text());
          return {
            status: web.status,
            text:
              text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .at(-1)
                ?.slice(5) ?? text,
          };
        }),
      );
    const hold = (body: object, headers: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const first = yield* Deferred.make<string>();
        const closing = yield* Deferred.make<void>();
        const held = yield* exchange(body, headers, (web) =>
          Effect.gen(function* () {
            const reader = web.body!.getReader();
            const { value } = yield* Effect.promise(() => reader.read());
            yield* Deferred.succeed(first, new TextDecoder().decode(value));
            yield* Deferred.await(closing);
            yield* Effect.promise(() => reader.cancel());
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() =>
          Effect.andThen(Deferred.succeed(closing, undefined), Fiber.await(held)),
        );
        return yield* Deferred.await(first);
      });
    const post = (body: object) =>
      send(
        body,
        session === undefined
          ? {}
          : {
              "mcp-session-id": session,
              "mcp-protocol-version": protocolVersion,
            },
      ).pipe(Effect.map(({ text }) => text));
    yield* post({
      id,
      method: "initialize",
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: clientName, version: "0" },
      },
    });
    yield* post({ method: "notifications/initialized" });
    const call = (name: string, args: object) =>
      post({ id: ++id, method: "tools/call", params: { name, arguments: args } }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(reply)),
        Effect.map(({ result }) => result),
      );
    const listTools = Effect.suspend(() =>
      post({ id: ++id, method: "tools/list", params: {} }),
    ).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(listing)),
      Effect.map(({ result }) => result),
    );
    const request = (body: object) => post(body);
    return { call, listTools, send, exchange, hold, request, programs: host.programs };
  });

export const approvalBackend = Effect.gen(function* () {
  const { AppId, AppSlug, ApprovalRequestId, OwnerId, ToolName, VersionId } = yield* Effect.promise(
    () => import("../../../packages/sdk/src/core.ts"),
  );
  const app = AppId.make("app_lab");
  const version = VersionId.make("dpl_lab");
  const unused = () => Effect.die("Unexpected MCP operation");
  let issued = 0;
  const backend: McpOptions["backend"] = {
    listSkills: unused,
    bundleSkills: unused,
    readSkill: unused,
    findEventSubscription: unused,
    subscribeEvent: unused,
    followEvent: unused,
    unsubscribeEvent: unused,
    authorizeElicitation: () => Effect.void,
    listApps: () =>
      Effect.succeed([{ id: app, slug: AppSlug.make("lab"), name: "Lab", activeVersion: version }]),
    listAccounts: () => Effect.succeed({}),
    listAccountsEach: ({ apps }) => Effect.forEach(apps, () => Effect.result(Effect.succeed({}))),
    listTools: () =>
      Effect.succeed({
        version,
        accounts: { app: {} },
        routers: [],
        items: [
          {
            app,
            version,
            name: ToolName.make("review"),
            description: "Review",
            inputSchema: { type: "object", properties: {} },
            readOnly: false,
          },
        ],
      }),
    searchableTools: unused,
    searchableKept: unused,
    searchTools: unused,
    callTool: ({ tool, input }) =>
      Effect.gen(function* () {
        const requestId = ApprovalRequestId.make(
          `apr_00000000-0000-4000-8000-${String(++issued).padStart(12, "0")}`,
        );
        return {
          status: "approval-required" as const,
          requestId,
          invocation: {
            app,
            owner: OwnerId.make("owner"),
            version,
            tool,
            kind: "mutation" as const,
            input: input ?? null,
            accounts: { app: {} },
          },
          elicitation: {
            mode: "form" as const,
            message: "Allow review?",
            requestedSchema: { type: "object" as const, properties: {} },
          },
          expiresAt: (yield* Clock.currentTimeMillis) + 60_000,
        };
      }),
    resumeInvocation: () => Effect.succeed({ status: "completed", value: "approved" }),
  };
  return backend;
});

export const routerBackend = (slugs: readonly string[], label: () => string) =>
  Effect.gen(function* () {
    const { AccountId, AppId, AppSlug, ToolName, ToolSearchListing, VersionId } =
      yield* Effect.promise(() => import("../../../packages/sdk/src/core.ts"));
    const base = yield* approvalBackend;
    const version = VersionId.make("dpl_router");
    const apps = slugs.map((slug) => ({
      id: AppId.make(`app_${slug}`),
      slug: AppSlug.make(slug),
      name: `Workspace ${slug}`,
      activeVersion: version,
    }));
    const backend: McpOptions["backend"] = {
      ...base,
      listApps: () => Effect.succeed(apps),
      listAccounts: () =>
        Effect.succeed({
          main: {
            cardinality: "one" as const,
            accounts: [{ id: AccountId.make("acc_main"), label: label(), description: null }],
          },
        }),
      searchableTools: ({ app, accounts }) =>
        Effect.succeed({
          listing: ToolSearchListing.make(app),
          version,
          accounts: accounts ?? { app: {} },
          routers: [],
        }),
      searchTools: ({ targets }) =>
        Effect.succeed({
          items: targets.flatMap(({ app }, target) =>
            ["read", "private"].map((name) => ({
              target,
              also: [],
              tool: {
                app,
                version,
                name: ToolName.make(name),
                description: "Read",
                inputSchema: { type: "object", properties: { query: { type: "string" } } },
                readOnly: true,
                ...(name === "private" ? { appOnly: true } : {}),
              },
            })),
          ),
          remaining: 0,
          missing: [],
        }),
    };
    return backend;
  });

export const catalogBackend = (
  apps: ReadonlyArray<{ readonly slug: string; readonly tools: number | ReadonlyArray<string> }>,
) =>
  Effect.gen(function* () {
    const { AppId, AppSlug, ToolName, ToolSearchListing, VersionId } = yield* Effect.promise(
      () => import("../../../packages/sdk/src/core.ts"),
    );
    const base = yield* approvalBackend;
    const version = VersionId.make("dpl_catalog");
    const namesOf = (tools: number | ReadonlyArray<string>) =>
      typeof tools === "number"
        ? Array.from({ length: tools }, (_, index) => `op_${String(index).padStart(3, "0")}`)
        : tools;
    const toolsOf = (app: string) =>
      namesOf(apps.find(({ slug }) => `app_${slug}` === app)?.tools ?? 0).map((name, index) => ({
        app: AppId.make(app),
        version,
        name: ToolName.make(name),
        description: `Operation ${index}`,
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
      }));
    const backend: McpOptions["backend"] = {
      ...base,
      listApps: () =>
        Effect.succeed(
          apps.map(({ slug }) => ({
            id: AppId.make(`app_${slug}`),
            slug: AppSlug.make(slug),
            name: `Workspace ${slug}`,
            activeVersion: version,
          })),
        ),
      listTools: ({ app, accounts }) =>
        Effect.succeed({
          version,
          accounts: accounts ?? { app: {} },
          routers: [],
          items: toolsOf(app),
        }),
      searchableTools: ({ app, accounts }) =>
        Effect.succeed({
          listing: ToolSearchListing.make(app),
          version,
          accounts: accounts ?? { app: {} },
          routers: [],
        }),
      searchableKept: (inputs) => Effect.succeed(inputs.map(() => undefined)),
      searchTools: ({ targets, query, offset, limit }) => {
        const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
        const ranked = targets.flatMap(({ app }, target) =>
          toolsOf(app)
            .filter((tool) => words.every((word) => `${app} ${tool.name}`.includes(word)))
            .map((tool) => ({ target, also: [], tool })),
        );
        const items = ranked.slice(offset, offset + limit);
        const remaining = Math.max(0, ranked.length - offset - items.length);
        return Effect.succeed({ items, remaining, missing: [] });
      },
      callTool: ({ tool }) => Effect.succeed({ status: "completed" as const, value: tool }),
    };
    return backend;
  });

export const missingToolBackend = (hinted: boolean, mayHaveWritten: boolean) =>
  Effect.gen(function* () {
    const { ToolNotFound } = yield* Effect.promise(
      () => import("../../../packages/sdk/src/core.ts"),
    );
    const backend = yield* approvalBackend;
    const [app] = yield* backend.listApps();
    if (app?.activeVersion == null) return yield* Effect.die("Missing the lab app");
    const version = app.activeVersion;
    return {
      ...backend,
      startDiscovery: () =>
        Effect.succeed({
          authority: "rev-1",
          discovery: {
            ...backend,
            resolvesCallAccounts: () => Effect.succeed(true),
            hintAppBySlug: () => Effect.succeed(hinted ? app : undefined),
          },
        }),
      callTool: ({ app, tool }) =>
        Effect.fail(
          new ToolNotFound({
            app,
            version,
            tool,
            ...(mayHaveWritten ? { mayHaveWritten: true } : {}),
          }),
        ),
    } satisfies McpOptions["backend"];
  });
