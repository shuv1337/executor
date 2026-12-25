import { expect } from "@effect/vitest";
import { inProcessMcp, localHost, routerBackend, tests } from "@executor-js/lab";
import { Data, Effect, Exit, Predicate, Queue, Record, Schema, Scope, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import declarations from "./event-stream.verifies.ts";

const revision = "2026-07-28";
const extension = "io.modelcontextprotocol/events";
const metadata = {
  "io.modelcontextprotocol/protocolVersion": revision,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const Json = Schema.fromJsonString(Schema.Unknown);
const message = (method: string, params: object, id: string | number = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params: { ...params, _meta: metadata },
});
const headersFor = (method: string, params: { readonly name?: string } = {}) => ({
  "mcp-protocol-version": revision,
  "mcp-method": method,
  ...(params.name === undefined ? {} : { "mcp-name": params.name }),
});
const messagesOf = (text: string) =>
  Effect.forEach(
    text.split("\n").filter((line) => line.startsWith("data:")),
    (line) => Schema.decodeUnknownEffect(Json)(line.slice("data:".length)),
  );
const notice = (kind: string, params: object, id: string | number = 1) => ({
  jsonrpc: "2.0",
  method: `notifications/events/${kind}`,
  params: { ...params, _meta: { "io.modelcontextprotocol/subscriptionId": id } },
});
const complete = (id: string | number = 1) => ({
  jsonrpc: "2.0",
  id,
  result: {
    resultType: "complete",
    _meta: { "io.modelcontextprotocol/subscriptionId": id },
  },
});

const objectEvent = {
  slug: "mail",
  name: "message.received",
  description: "A message arrived",
  filters: { type: "object", properties: {} },
  payload: { type: "object" },
};
const eventTypes = [
  objectEvent,
  { ...objectEvent, name: "count.changed", payload: { type: "number" } },
  { ...objectEvent, name: "remote.changed", relayed: true },
];
class GrantForbidden extends Data.TaggedError("GrantForbidden") {}
class EventAccessRevoked extends Data.TaggedError("EventAccessRevoked") {}
class EventNotFound extends Data.TaggedError("EventNotFound")<{ readonly kind: "event" }> {}
class EventSubscriptionInvalid extends Data.TaggedError("EventSubscriptionInvalid")<{
  readonly field: string;
  readonly message: string;
}> {}
type FollowEvent = Parameters<typeof inProcessMcp>[0]["backend"]["followEvent"];
type FollowedEvent = Stream.Success<Effect.Success<ReturnType<FollowEvent>>["events"]>;

const connect = Effect.fnUntraced(function* (options: {
  readonly eventStreams?: boolean;
  readonly toolMode?: "legacy" | "per-app" | "optimized" | "all-tools";
  readonly follow?: FollowEvent;
}) {
  const client = yield* inProcessMcp({
    ...(options.eventStreams === undefined ? {} : { eventStreams: options.eventStreams }),
    toolMode: Effect.succeed(options.toolMode ?? "legacy"),
    backend: {
      ...(yield* routerBackend(["mail"], () => "Work")),
      eventDefinitions: () => Effect.succeed(eventTypes),
      ...(options.follow === undefined ? {} : { followEvent: options.follow }),
    },
  });
  const ask = (
    method: string,
    params: { readonly name?: string; readonly [key: string]: unknown } = {},
    headers: Readonly<Record<string, string | undefined>> = {},
  ) => {
    const sent: Readonly<Record<string, string | undefined>> = {
      ...headersFor(method, params),
      ...headers,
    };
    return client
      .exchange(message(method, params), Record.filter(sent, Predicate.isString), (web) =>
        Effect.map(
          Effect.promise(() => web.text()),
          (text) => ({ status: web.status, type: web.headers.get("content-type"), text }),
        ),
      )
      .pipe(
        Effect.flatMap(({ status, type, text }) =>
          Effect.map(
            type?.startsWith("text/event-stream")
              ? messagesOf(text)
              : Effect.map(Schema.decodeUnknownEffect(Json)(text), (body) => [body]),
            (messages) => ({ status, type, messages }),
          ),
        ),
      );
  };
  return { client, ask };
});
const refusal = (code: number, data?: object) => ({
  status: 200,
  type: expect.stringContaining("application/json"),
  messages: [
    { jsonrpc: "2.0", id: 1, error: expect.objectContaining({ code, ...(data && { data }) }) },
  ],
});

const post = (path: string, data: unknown) =>
  HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(data));
const json = <A>(
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
  status = 200,
) =>
  Effect.gen(function* () {
    const response = yield* client.execute(request);
    const text = yield* response.text;
    expect(response.status, `${request.url.split("?")[0]} ${text.slice(0, 300)}`).toBe(status);
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text);
  });
const Redirect = Schema.Struct({ url: Schema.String });

const issues = (
  events: string,
) => `import { defineApp, event, object, string, mutation, router } from "apps";
const open = mutation({ input: object({ repo: string(), title: string() }) }, async (ctx, input) => {
  ctx.events.emit("issue.opened", { title: input.title }, { filters: { repo: input.repo } });
  return "emitted";
});
export default defineApp({ events: ${events} }, { tools: router({ open }) });`;
const opened = (filters: string) =>
  `{ "issue.opened": event({ description: "An issue was opened", filters: ${filters}, payload: object({ title: string() }) }) }`;
const filtered = issues(opened("{ repo: string() }"));

const local = Effect.gen(function* () {
  const host = yield* localHost;
  const admin = yield* host.http();
  const browser = yield* host.http({ credential: "none", origin: host.baseUrl });
  const agent = yield* host.http({ credential: "none", cookies: "none" });
  const { version } = yield* json(
    admin,
    HttpClientRequest.get("/api/framework/release"),
    Schema.Struct({ version: Schema.String }),
  );
  const deploy = (target: { readonly name: string } | { readonly app: string }, content: string) =>
    json(
      admin,
      post("/v1/apps/deploy", {
        owner: "local",
        ...target,
        files: [
          { path: "index.ts", content },
          {
            path: "package.json",
            content: JSON.stringify({
              name: "app",
              private: true,
              type: "module",
              dependencies: { apps: version },
            }),
          },
        ],
      }),
      Schema.Struct({ app: Schema.Struct({ id: Schema.String, slug: Schema.String }) }),
    ).pipe(Effect.map(({ app }) => app));
  const { id: app, slug } = yield* deploy({ name: "Issues" }, filtered);

  const link = yield* json(admin, HttpClientRequest.post("/auth/pair"), Redirect);
  const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get("pair");
  yield* json(browser, post("/auth/exchange", { token }), Schema.Unknown);
  const redirect = "http://127.0.0.1:9/callback";
  const registered = yield* json(
    agent,
    post("/api/auth/oauth2/register", {
      client_name: "Event stream test",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
    Schema.Struct({ client_id: Schema.String }),
    201,
  );
  const client = {
    client_id: registered.client_id,
    redirect_uri: redirect,
    resource: `${host.baseUrl}/mcp`,
  };
  const query = new URLSearchParams({
    ...client,
    response_type: "code",
    scope: "mcp offline_access",
    state: "event-stream-test",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
  });
  const asked = yield* json(
    browser,
    HttpClientRequest.get(`/api/auth/oauth2/authorize?${query}`).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
    ),
    Redirect,
  );
  const consent = yield* json(
    browser,
    post("/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: new URL(asked.url, host.baseUrl).search.slice(1),
    }),
    Redirect,
  );
  const { access_token } = yield* json(
    agent,
    HttpClientRequest.post("/api/auth/oauth2/token").pipe(
      HttpClientRequest.bodyUrlParams({
        ...client,
        grant_type: "authorization_code",
        code: new URL(consent.url).searchParams.get("code") ?? "",
        code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      }),
    ),
    Schema.Struct({ access_token: Schema.RedactedFromValue(Schema.String) }),
  );
  const signedIn = HttpClient.mapRequest(agent, HttpClientRequest.bearerToken(access_token));

  const stream = (id: number, params: { readonly name: string; readonly [key: string]: unknown }) =>
    Effect.gen(function* () {
      const response = yield* signedIn.execute(
        post("/mcp", message("events/stream", params, id)).pipe(
          HttpClientRequest.setHeaders({
            accept: "application/json, text/event-stream",
            ...headersFor("events/stream", params),
          }),
        ),
      );
      expect(response.headers["content-type"]).toContain("text/event-stream");
      const received = yield* Queue.unbounded<unknown>();
      yield* response.stream.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter((line) => line.startsWith("data:")),
        Stream.mapEffect((line) => Schema.decodeUnknownEffect(Json)(line.slice("data:".length))),
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.ensuring(Queue.offer(received, "closed")),
        Effect.forkScoped,
      );
      return Queue.take(received);
    });
  const emit = (repo: string, title: string) =>
    json(
      admin,
      post("/v1/tools/call", { app, tool: "open", input: { repo, title } }),
      Schema.Unknown,
    );
  const revoke = Effect.gen(function* () {
    const grants = yield* json(
      browser,
      HttpClientRequest.get("/api/auth/mcp/grants"),
      Schema.Array(Schema.Struct({ grant: Schema.Struct({ id: Schema.String }) })),
    );
    expect(grants).toHaveLength(1);
    yield* json(
      browser,
      post("/api/auth/mcp/grants/revoke", { id: grants[0]!.grant.id }),
      Schema.Unknown,
    );
  });
  const finish = Effect.andThen(revoke, host.clock.advance("1 second"));
  return {
    clock: host.clock,
    slug,
    deploy: (files: string) => deploy({ app }, files),
    emit,
    stream,
    revoke,
    finish,
  };
});
const Active = Schema.Struct({ params: Schema.Struct({ cursor: Schema.String }) });
const cursorOf = (active: unknown) =>
  Effect.map(Schema.decodeUnknownEffect(Active)(active), ({ params }) => params.cursor);
const anyCursor = expect.stringMatching(/^v1\./u);
const occurrence = (name: string, data: object) => ({
  eventId: expect.any(String),
  name,
  timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/u),
  data,
  cursor: anyCursor,
});

tests(declarations, {
  discover: () =>
    Effect.gen(function* () {
      for (const toolMode of ["legacy", "per-app", "optimized", "all-tools"] as const) {
        const { client, ask } = yield* connect({ eventStreams: true, toolMode });
        const discovered = yield* ask("server/discover");
        expect(discovered.messages, toolMode).toMatchObject([
          { result: { capabilities: { events: {}, extensions: { [extension]: {} } } } },
        ]);
        const stateful = yield* client.send(
          {
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "older", version: "0" },
            },
          },
          {},
        );
        expect(stateful.text, toolMode).toContain('"protocolVersion":"2025-11-25"');
        expect(stateful.text, toolMode).not.toContain(extension);
      }
      const { ask } = yield* connect({ eventStreams: true });
      const both = ["webhook", "push"];
      expect((yield* ask("events/list")).messages).toMatchObject([
        {
          result: {
            events: [
              { name: "executor.app_event", delivery: both },
              { name: "mail.message.received", delivery: both },
              { name: "mail.count.changed", delivery: ["webhook"] },
              { name: "mail.remote.changed", delivery: ["webhook"] },
            ],
          },
        },
      ]);
    }),
  live: () =>
    Effect.gen(function* () {
      const { clock, slug, emit, stream, finish } = yield* local;
      const name = `${slug}.issue.opened`;
      const one = yield* stream(1, { name, arguments: { repo: "acme/widgets" }, heartbeatMs: 1 });
      const every = yield* stream(2, { name: "executor.app_event", heartbeatMs: 600_000 });
      expect(yield* one).toEqual(
        notice("active", { cursor: anyCursor, truncated: false, heartbeatMs: 5_000 }),
      );
      expect(yield* every).toEqual(
        notice("active", { cursor: anyCursor, truncated: false, heartbeatMs: 25_000 }, 2),
      );
      yield* emit("acme/other", "Elsewhere");
      yield* clock.advance("1 millis");
      yield* emit("acme/widgets", "Broken");
      yield* clock.advance("1 second");
      expect(yield* one).toEqual(notice("event", occurrence(name, { title: "Broken" })));
      for (const title of ["Elsewhere", "Broken"])
        expect(yield* every).toEqual(
          notice(
            "event",
            occurrence("executor.app_event", { app: slug, event: "issue.opened", data: { title } }),
            2,
          ),
        );
      yield* clock.advance("5 seconds");
      yield* emit("acme/widgets", "Again");
      yield* clock.advance("1 second");
      expect(yield* one).toEqual(notice("heartbeat", { cursor: anyCursor }));
      expect(yield* one).toEqual(notice("event", occurrence(name, { title: "Again" })));
      yield* finish;
    }),
  resume: () =>
    Effect.gen(function* () {
      const { clock, slug, emit, stream, finish } = yield* local;
      const params = { name: `${slug}.issue.opened`, arguments: { repo: "acme/widgets" } };
      const cursor = yield* cursorOf(yield* yield* stream(1, params));
      yield* clock.advance("1 second");
      yield* emit("acme/widgets", "First");
      yield* clock.advance("20 seconds");
      yield* emit("acme/widgets", "Second");
      yield* clock.advance("1 second");
      const resumed = yield* stream(2, { ...params, cursor });
      const recent = yield* stream(3, { ...params, cursor, maxAgeMs: 5_000 });
      yield* emit("acme/widgets", "Third");
      yield* clock.advance("1 second");
      expect(yield* resumed).toMatchObject(notice("active", { truncated: false }, 2));
      for (const title of ["First", "Second", "Third"])
        expect(yield* resumed).toEqual(notice("event", occurrence(params.name, { title }), 2));
      expect(yield* recent).toMatchObject(notice("active", { truncated: true }, 3));
      for (const title of ["Second", "Third"])
        expect(yield* recent).toEqual(notice("event", occurrence(params.name, { title }), 3));
      yield* finish;
    }),
  gap: () =>
    Effect.gen(function* () {
      const event = (id: string): FollowedEvent => ({
        kind: "event",
        eventId: id,
        name: "mail.message.received",
        timestamp: "2026-01-01T00:00:00.000Z",
        data: { id },
        cursor: id,
      });
      const { ask } = yield* connect({
        eventStreams: true,
        follow: () =>
          Effect.succeed({
            cursor: "start",
            truncated: false,
            payload: { type: "object" },
            events: Stream.make<ReadonlyArray<FollowedEvent>>(
              { kind: "heartbeat", cursor: "fresh", truncated: true },
              { kind: "fault", cursor: "fresh" },
              { kind: "fault", cursor: "fresh" },
              event("after"),
            ),
          }),
      });
      const { messages } = yield* ask("events/stream", { name: "mail.message.received" });
      expect(messages).toEqual([
        notice("active", { cursor: "start", truncated: false, heartbeatMs: 15_000 }),
        notice("active", { cursor: "fresh", truncated: true, heartbeatMs: 15_000 }),
        notice("error", { error: { code: -32603, message: expect.any(String) } }),
        notice("event", {
          eventId: "after",
          name: "mail.message.received",
          timestamp: "2026-01-01T00:00:00.000Z",
          data: { id: "after" },
          cursor: "after",
        }),
        complete(),
      ]);
    }),
  "access-revoked": () =>
    Effect.gen(function* () {
      const { clock, slug, stream, revoke } = yield* local;
      const idle = yield* stream(1, { name: `${slug}.issue.opened` });
      expect(yield* idle).toMatchObject(notice("active", { truncated: false }));
      yield* clock.advance("2 seconds");
      yield* revoke;
      yield* clock.advance("1 second");
      expect(yield* idle).toEqual(
        notice("terminated", {
          error: { code: -32024, message: expect.any(String), data: { reason: "Access revoked" } },
        }),
      );
      expect(yield* idle).toEqual(complete());
      expect(yield* idle).toBe("closed");
    }),
  "event-removed": () =>
    Effect.gen(function* () {
      const { clock, slug, deploy, stream } = yield* local;
      const name = `${slug}.issue.opened`;
      const every = yield* stream(1, { name, heartbeatMs: 25_000 });
      const one = yield* stream(2, { name, arguments: { repo: "acme/widgets" } });
      yield* every;
      yield* one;
      yield* deploy(
        issues(opened("{ label: string() }")).replace("repo: input.repo", "label: input.repo"),
      );
      yield* clock.advance("15 seconds");
      expect(yield* one).toEqual(
        notice(
          "terminated",
          {
            error: {
              code: -32026,
              message: expect.any(String),
              data: { feature: "inputSchema", reason: "schema_changed" },
            },
          },
          2,
        ),
      );
      expect(yield* one).toEqual(complete(2));
      yield* deploy(issues("{}").replace(/ {2}ctx\.events\.emit.*\n/u, ""));
      yield* clock.advance("25 seconds");
      expect(yield* every).toEqual(
        notice("terminated", {
          error: { code: -32023, message: expect.any(String), data: { kind: "event" } },
        }),
      );
      expect(yield* every).toEqual(complete());
    }),
  refused: () =>
    Effect.gen(function* () {
      const followed: Array<string> = [];
      const { ask } = yield* connect({
        eventStreams: true,
        follow: ({ key }) =>
          Effect.gen(function* () {
            followed.push(key.name);
            if (key.name === "mail.forbidden") return yield* new GrantForbidden();
            if (key.name === "mail.revoked") return yield* new EventAccessRevoked();
            if (key.name === "mail.filtered")
              return yield* new EventSubscriptionInvalid({ field: "arguments", message: "No" });
            const type = eventTypes.find(({ name }) => key.name === `mail.${name}`);
            if (type === undefined || "relayed" in type)
              return yield* new EventNotFound({ kind: "event" });
            return { cursor: "c", truncated: false, payload: type.payload, events: Stream.empty };
          }),
      });
      const open = (
        params: { readonly name?: string; readonly [key: string]: unknown },
        headers?: Readonly<Record<string, string | undefined>>,
      ) => ask("events/stream", params, headers);
      const push = { feature: "deliveryMode", value: "push" };
      expect(yield* open({ name: "mail.unknown" })).toEqual(refusal(-32023, { kind: "event" }));
      expect(yield* open({ name: "absent.event" })).toEqual(refusal(-32023, { kind: "event" }));
      expect(yield* open({ name: "mail.forbidden" })).toEqual(refusal(-32024));
      expect(yield* open({ name: "mail.revoked" })).toEqual(refusal(-32024));
      expect(yield* open({ name: "mail.remote.changed" })).toEqual(refusal(-32026, push));
      expect(
        yield* open({
          name: "executor.app_event",
          arguments: { app: "mail", event: "remote.changed" },
        }),
      ).toEqual(refusal(-32026, push));
      expect(yield* open({ name: "mail.count.changed" })).toEqual(refusal(-32026, push));
      expect(yield* open({ name: "mail.filtered" })).toEqual(
        refusal(-32602, { field: "arguments" }),
      );
      expect(
        yield* open({ name: "executor.app_event", arguments: { event: "message.received" } }),
      ).toEqual(refusal(-32602, { field: "arguments" }));
      expect(yield* open({ name: "mail.message.received", maxAgeMs: "soon" })).toEqual(
        refusal(-32602),
      );
      expect(yield* open({}, { "mcp-name": "mail.message.received" })).toMatchObject({
        status: 400,
        messages: [{ error: { code: -32020 } }],
      });
      followed.length = 0;
      const name = "mail.message.received";
      for (const [headers, status, code] of [
        [{ "mcp-name": undefined }, 400, -32020],
        [{ "mcp-name": "mail.other" }, 400, -32020],
        [{ "mcp-name": "=?base64?!?=" }, 400, -32020],
        [{ "mcp-method": "events/list" }, 400, -32020],
        [{ "mcp-protocol-version": "2025-11-25" }, 400, -32020],
        [{ "mcp-session-id": "held" }, 400, -32600],
        [{ accept: "application/json" }, 406, -32600],
        [{ accept: "application/json, text/event-stream;q=0" }, 406, -32600],
        [{ accept: "application/json, text/event-stream;q=2" }, 406, -32600],
        [{ "content-type": "text/plain" }, 415, -32600],
        [{ origin: "https://elsewhere.test" }, 403, -32600],
      ] as const)
        expect(
          yield* open({ name }, headers),
          `${status} ${Object.entries(headers)}`,
        ).toMatchObject({
          status,
          messages: [{ error: { code } }],
        });
      expect(followed).toEqual([]);
      expect(
        (yield* open({ name }, { "mcp-name": `=?base64?${btoa(name)}?=` })).messages,
      ).toMatchObject([{ method: "notifications/events/active" }, { result: {} }]);
    }),
  limit: () =>
    Effect.gen(function* () {
      const { client } = yield* connect({
        eventStreams: true,
        follow: () =>
          Effect.succeed({
            cursor: "c",
            truncated: false,
            payload: { type: "object" },
            events: Stream.never,
          }),
      });
      const params = { name: "mail.message.received" };
      const open = client.hold(
        message("events/stream", params),
        headersFor("events/stream", params),
      );
      const first = yield* Scope.make();
      expect(yield* open.pipe(Scope.provide(first))).toContain("notifications/events/active");
      yield* Effect.replicateEffect(open, 31);
      const refused = yield* open;
      expect(refused).toContain("-32025");
      expect(yield* Schema.decodeUnknownEffect(Json)(refused)).toMatchObject({
        id: 1,
        error: { code: -32025, data: { limit: "subscriptions", max: 32 } },
      });
      yield* Scope.close(first, Exit.void);
      expect(yield* open).toContain("notifications/events/active");
    }),
  "webhook-only-server": () =>
    Effect.gen(function* () {
      const { ask } = yield* connect({ toolMode: "optimized" });
      const { messages } = yield* ask("server/discover");
      expect(messages).toMatchObject([{ result: { capabilities: expect.any(Object) } }]);
      expect(JSON.stringify(messages)).not.toContain(extension);
      expect((yield* ask("events/list")).messages).toMatchObject([
        {
          result: { events: eventTypes.concat(objectEvent).map(() => ({ delivery: ["webhook"] })) },
        },
      ]);
      expect(yield* ask("events/stream", { name: "executor.app_event" })).toEqual(
        refusal(-32026, { feature: "deliveryMode", value: "push" }),
      );
    }),
});
