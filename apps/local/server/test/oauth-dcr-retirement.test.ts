import { expect } from "@effect/vitest";
import { fixedAnswer, localHost, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./oauth-dcr-retirement.verifies.ts";

const FrameworkRelease = Schema.Struct({ version: Schema.String });
const DeployedApp = Schema.Struct({ app: Schema.Struct({ id: Schema.String }) });
const Connection = Schema.Struct({ id: Schema.String });
const Redirect = Schema.Struct({
  status: Schema.Literal("redirect"),
  authorizationUrl: Schema.String,
  redirectUri: Schema.String,
});
const Account = Schema.Struct({ id: Schema.String });
const StoredClient = Schema.Struct({
  id: Schema.String,
  clientId: Schema.String,
  source: Schema.Literals(["registered", "metadata", "manual"]),
});
const Failure = Schema.Struct({
  _tag: Schema.String,
  reason: Schema.optional(Schema.String),
  cause: Schema.optional(
    Schema.Struct({
      stage: Schema.String,
      status: Schema.optional(Schema.Number),
      providerError: Schema.optional(Schema.String),
    }),
  ),
});
const ToolCallOutput = Schema.Struct({
  status: Schema.Literal("completed"),
  value: Schema.Struct({ token: Schema.String }),
});

const appSource = (issuerUrl: string) => `import {
  defineApp,
  defineProvider,
  oauth2,
  object,
  query,
  router,
} from "apps";

const service = defineProvider({
  name: "Issuer",
  auth: { oauth: oauth2({ discover: ${JSON.stringify(`${issuerUrl}/mcp`)} }) },
});

export default defineApp(
  { user: { accounts: { service } } },
  async ({ user: { accounts } }) => ({
    tools: router({
      read: query({ input: object({}) }, async () => ({
        token: accounts.service.fields.access_token,
      })),
    }),
  }),
);
`;

const setupHarness = Effect.gen(function* () {
  const host = yield* localHost;
  const client = yield* host.http();
  const issuer = yield* startFixedServer({}, { name: "oauth-issuer", recordBodies: true });

  const setMetadata = (registration: boolean) =>
    Effect.all([
      issuer.answer("/.well-known/oauth-protected-resource/mcp", {
        resource: `${issuer.url}/mcp`,
        authorization_servers: [issuer.url],
      }),
      issuer.answer("/.well-known/oauth-authorization-server", {
        issuer: issuer.url,
        authorization_endpoint: `${issuer.url}/authorize`,
        token_endpoint: `${issuer.url}/token`,
        ...(registration ? { registration_endpoint: `${issuer.url}/register` } : {}),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "client_secret_post",
          "client_secret_basic",
          "none",
        ],
      }),
    ]);

  const setRegistration = (clientId: string, clientSecret: string) =>
    issuer.answer(
      "/register",
      fixedAnswer(201, {
        client_id: clientId,
        client_secret: clientSecret,
        token_endpoint_auth_method: "client_secret_post",
      }),
    );

  const setTokens = (accessToken: string, refreshToken: string, expiresIn = 60) =>
    issuer.answer(
      "/token",
      fixedAnswer(200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: expiresIn,
        refresh_token: refreshToken,
      }),
    );

  yield* setMetadata(true);
  yield* setRegistration("dcr-1", "secret-1");
  yield* setTokens("access-1", "refresh-1");

  const call = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.flatMap((response) =>
        response.text.pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === "" ? undefined : (JSON.parse(text) as unknown),
          })),
        ),
      ),
      Effect.scoped,
      Effect.orDie,
    );

  const createApp = (name: string) =>
    Effect.gen(function* () {
      const release = yield* call(HttpClientRequest.get("/api/framework/release"));
      expect(release.status, JSON.stringify(release.body)).toBe(200);
      const { version } = Schema.decodeUnknownSync(FrameworkRelease)(release.body);
      const response = yield* call(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/apps/deploy"), {
          owner: "local",
          name,
          files: [
            {
              path: "package.json",
              content: JSON.stringify({
                name: "app",
                private: true,
                type: "module",
                dependencies: { apps: version },
              }),
            },
            { path: "index.ts", content: appSource(issuer.url) },
          ],
        }),
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return Schema.decodeUnknownSync(DeployedApp)(response.body).app.id;
    });

  const startOAuth = (
    appId: string,
    options: {
      readonly account?: string;
      readonly client?: { readonly id: string } | { readonly automatic: true };
    } = {},
  ) =>
    Effect.gen(function* () {
      const created = yield* call(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/account-connections"), {
          owner: "local",
          target: { app: appId, requirement: "service" },
          ...(options.account === undefined ? {} : { account: options.account }),
        }),
      );
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const connection = Schema.decodeUnknownSync(Connection)(created.body).id;
      const started = yield* call(
        HttpClientRequest.bodyJsonUnsafe(
          HttpClientRequest.post("/v1/account-connections/oauth/start"),
          {
            connection,
            owner: "local",
            method: "oauth",
            redirectUri: `${host.baseUrl}/api/oauth/callback`,
            ...(options.client === undefined ? {} : { client: options.client }),
          },
        ),
      );
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      const redirect = Schema.decodeUnknownSync(Redirect)(started.body);
      const authorization = new URL(redirect.authorizationUrl);
      const state = authorization.searchParams.get("state");
      const clientId = authorization.searchParams.get("client_id");
      expect(state).not.toBeNull();
      expect(clientId).not.toBeNull();
      return {
        connection,
        redirectUri: redirect.redirectUri,
        state: state!,
        clientId: clientId!,
      };
    });

  const completeOAuth = (
    started: { readonly connection: string; readonly redirectUri: string; readonly state: string },
    params: Readonly<Record<string, string>>,
  ) => {
    const callback = new URL(started.redirectUri);
    callback.searchParams.set("state", started.state);
    callback.searchParams.set("iss", issuer.url);
    for (const [key, value] of Object.entries(params)) callback.searchParams.set(key, value);
    return call(
      HttpClientRequest.bodyJsonUnsafe(
        HttpClientRequest.post("/v1/account-connections/oauth/complete"),
        {
          connection: started.connection,
          owner: "local",
          callbackUrl: callback.href,
        },
      ),
    );
  };

  const connect = (
    appId: string,
    options: Parameters<typeof startOAuth>[1] = {},
    code = "code-1",
  ) =>
    Effect.gen(function* () {
      const started = yield* startOAuth(appId, options);
      const completed = yield* completeOAuth(started, { code });
      expect(completed.status, JSON.stringify(completed.body)).toBe(200);
      return {
        account: Schema.decodeUnknownSync(Account)(completed.body).id,
        clientId: started.clientId,
      };
    });

  const callRead = (appId: string) =>
    call(
      HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/tools/call"), {
        app: appId,
        tool: "read",
        input: {},
      }),
    );

  const listClients = () =>
    call(
      HttpClientRequest.get("/v1/oauth-clients").pipe(
        HttpClientRequest.setUrlParams({ owner: "local", issuer: issuer.url }),
      ),
    ).pipe(
      Effect.map((response) => {
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return Schema.decodeUnknownSync(Schema.Array(StoredClient))(response.body);
      }),
    );

  const registrationCount = () =>
    issuer.exchanges.pipe(
      Effect.map(
        (entries) =>
          entries.filter((entry) => entry.method === "POST" && entry.path === "/register").length,
      ),
    );

  return {
    host,
    issuer,
    call,
    setMetadata,
    setRegistration,
    setTokens,
    createApp,
    startOAuth,
    completeOAuth,
    connect,
    callRead,
    listClients,
    registrationCount,
  };
});

tests(declarations, {
  "shared-dcr-refresh-retires-client": () =>
    Effect.gen(function* () {
      const h = yield* setupHarness;
      const appId = yield* h.createApp("Shared DCR Refresh");
      const first = yield* h.connect(appId);
      expect(first.clientId).toBe("dcr-1");
      expect(yield* h.registrationCount()).toBe(1);
      expect((yield* h.listClients()).map((c) => `${c.source}:${c.clientId}`)).toEqual([
        "registered:dcr-1",
      ]);

      yield* h.host.clock.advance("61 seconds");
      yield* h.issuer.answer("/token", fixedAnswer(401, { error: "invalid_client" }));

      const failed = yield* h.callRead(appId);
      expect(failed.status, JSON.stringify(failed.body)).toBe(502);
      expect(Schema.decodeUnknownSync(Failure)(failed.body)).toMatchObject({
        _tag: "OAuthRenewalFailed",
        reason: "client_rejected",
        cause: { stage: "refresh", status: 401, providerError: "invalid_client" },
      });
      expect(yield* h.listClients()).toEqual([]);

      yield* h.setTokens("access-after-transient", "refresh-after-transient");
      const stillRenewable = yield* h.callRead(appId);
      expect(stillRenewable.status, JSON.stringify(stillRenewable.body)).toBe(200);
      expect(Schema.decodeUnknownSync(ToolCallOutput)(stillRenewable.body)).toEqual({
        status: "completed",
        value: { token: "access-after-transient" },
      });

      yield* h.setRegistration("dcr-2", "secret-2");
      yield* h.setTokens("access-2", "refresh-2");
      const reconnected = yield* h.connect(appId, { account: first.account }, "code-2");
      expect(reconnected.account).toBe(first.account);
      expect(reconnected.clientId).toBe("dcr-2");
      expect(yield* h.registrationCount()).toBe(2);
      expect((yield* h.listClients()).map((c) => `${c.source}:${c.clientId}`)).toEqual([
        "registered:dcr-2",
      ]);
    }),

  "connection-dcr-refresh-retires-client": () =>
    Effect.gen(function* () {
      const h = yield* setupHarness;
      const appId = yield* h.createApp("Connection DCR Refresh");
      const shared = yield* h.connect(appId);
      expect(shared.clientId).toBe("dcr-1");

      yield* h.setRegistration("dcr-conn-1", "secret-conn-1");
      yield* h.setTokens("access-conn-1", "refresh-conn-1");
      const second = yield* h.connect(appId, {}, "code-conn-1");
      expect(second.clientId).toBe("dcr-conn-1");
      expect(yield* h.registrationCount()).toBe(2);
      expect((yield* h.listClients()).map((c) => `${c.source}:${c.clientId}`)).toEqual([
        "registered:dcr-1",
      ]);

      yield* h.host.clock.advance("61 seconds");
      yield* h.issuer.answer("/token", fixedAnswer(401, { error: "invalid_client" }));

      const failed = yield* h.callRead(appId);
      expect(failed.status, JSON.stringify(failed.body)).toBe(502);
      expect(Schema.decodeUnknownSync(Failure)(failed.body)).toMatchObject({
        _tag: "OAuthRenewalFailed",
        reason: "client_rejected",
        cause: { stage: "refresh", status: 401, providerError: "invalid_client" },
      });
      expect((yield* h.listClients()).map((c) => `${c.source}:${c.clientId}`)).toEqual([
        "registered:dcr-1",
      ]);

      yield* h.setRegistration("dcr-conn-2", "secret-conn-2");
      yield* h.setTokens("access-conn-2", "refresh-conn-2");
      const reconnected = yield* h.connect(appId, { account: second.account }, "code-conn-2");
      expect(reconnected.account).toBe(second.account);
      expect(reconnected.clientId).toBe("dcr-conn-2");
      expect(yield* h.registrationCount()).toBe(3);
    }),

  "manual-client-refresh-not-retired": () =>
    Effect.gen(function* () {
      const h = yield* setupHarness;
      const appId = yield* h.createApp("Manual Client Refresh");

      const dcrAccount = yield* h.connect(appId);
      expect(dcrAccount.clientId).toBe("dcr-1");
      yield* h.host.clock.advance("61 seconds");
      yield* h.issuer.answer("/token", fixedAnswer(401, {}));
      const ambiguous = yield* h.callRead(appId);
      expect(ambiguous.status, JSON.stringify(ambiguous.body)).toBe(502);
      expect(Schema.decodeUnknownSync(Failure)(ambiguous.body)).toMatchObject({
        _tag: "OAuthRenewalFailed",
        reason: "client_rejected",
      });
      expect((yield* h.listClients()).map((c) => `${c.source}:${c.clientId}`)).toEqual([
        "registered:dcr-1",
      ]);

      yield* h.setTokens("manual-access-1", "manual-refresh-1");
      const createdClient = yield* h.call(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/oauth-clients"), {
          owner: "local",
          issuer: h.issuer.url,
          clientId: "manual-1",
          clientSecret: "manual-secret-1",
        }),
      );
      expect(createdClient.status, JSON.stringify(createdClient.body)).toBe(200);
      const manual = Schema.decodeUnknownSync(StoredClient)(createdClient.body);
      expect(manual.source).toBe("manual");

      const manualAccount = yield* h.connect(appId, { client: { id: manual.id } }, "manual-code-1");
      expect(manualAccount.clientId).toBe("manual-1");
      const registrationsBefore = yield* h.registrationCount();

      yield* h.host.clock.advance("61 seconds");
      yield* h.issuer.answer("/token", fixedAnswer(401, { error: "invalid_client" }));
      const failed = yield* h.callRead(appId);
      expect(failed.status, JSON.stringify(failed.body)).toBe(502);
      expect(Schema.decodeUnknownSync(Failure)(failed.body)).toMatchObject({
        _tag: "OAuthRenewalFailed",
        reason: "client_rejected",
        cause: { stage: "refresh", status: 401, providerError: "invalid_client" },
      });

      const remaining = yield* h.listClients();
      expect(remaining.some((c) => c.id === manual.id && c.source === "manual")).toBe(true);
      const reconnecting = yield* h.startOAuth(appId, { account: manualAccount.account });
      expect(reconnecting.clientId).toBe("manual-1");
      expect(yield* h.registrationCount()).toBe(registrationsBefore);
    }),

  "callback-invalid-client-retires-dcr": () =>
    Effect.gen(function* () {
      const h = yield* setupHarness;
      const appId = yield* h.createApp("Callback Invalid Client");

      const shared = yield* h.connect(appId);
      expect(shared.clientId).toBe("dcr-1");

      yield* h.setRegistration("dcr-conn-1", "secret-conn-1");
      yield* h.setTokens("access-conn-1", "refresh-conn-1");
      const perConnection = yield* h.connect(appId, {}, "code-conn-1");
      expect(perConnection.clientId).toBe("dcr-conn-1");
      expect(yield* h.registrationCount()).toBe(2);

      const unauthorizedAttempt = yield* h.startOAuth(appId, { account: shared.account });
      expect(unauthorizedAttempt.clientId).toBe("dcr-1");
      const unauthorized = yield* h.completeOAuth(unauthorizedAttempt, {
        error: "unauthorized_client",
      });
      expect(unauthorized.status, JSON.stringify(unauthorized.body)).toBe(400);
      expect(Schema.decodeUnknownSync(Failure)(unauthorized.body)).toMatchObject({
        _tag: "OAuthCompletionFailed",
        reason: "invalid_client",
        cause: { stage: "authorize", providerError: "unauthorized_client" },
      });
      expect((yield* h.listClients()).map((c) => `${c.source}:${c.clientId}`)).toEqual([
        "registered:dcr-1",
      ]);

      const sharedAttempt = yield* h.startOAuth(appId, { account: shared.account });
      expect(sharedAttempt.clientId).toBe("dcr-1");
      const sharedRejected = yield* h.completeOAuth(sharedAttempt, { error: "invalid_client" });
      expect(sharedRejected.status, JSON.stringify(sharedRejected.body)).toBe(400);
      expect(Schema.decodeUnknownSync(Failure)(sharedRejected.body)).toMatchObject({
        _tag: "OAuthCompletionFailed",
        reason: "registered_client_rejected",
        cause: { stage: "authorize", providerError: "invalid_client" },
      });
      expect(yield* h.listClients()).toEqual([]);

      yield* h.setRegistration("dcr-2", "secret-2");
      yield* h.setTokens("access-2", "refresh-2");
      const sharedNext = yield* h.connect(appId, { account: shared.account }, "code-2");
      expect(sharedNext.clientId).toBe("dcr-2");
      expect(yield* h.registrationCount()).toBe(3);

      const connAttempt = yield* h.startOAuth(appId, { account: perConnection.account });
      expect(connAttempt.clientId).toBe("dcr-conn-1");
      const connRejected = yield* h.completeOAuth(connAttempt, { error: "invalid_client" });
      expect(connRejected.status, JSON.stringify(connRejected.body)).toBe(400);
      expect(Schema.decodeUnknownSync(Failure)(connRejected.body)).toMatchObject({
        _tag: "OAuthCompletionFailed",
        reason: "registered_client_rejected",
        cause: { stage: "authorize", providerError: "invalid_client" },
      });

      yield* h.setRegistration("dcr-conn-2", "secret-conn-2");
      yield* h.setTokens("access-conn-2", "refresh-conn-2");
      const connNext = yield* h.connect(appId, { account: perConnection.account }, "code-conn-2");
      expect(connNext.clientId).toBe("dcr-conn-2");
      expect(yield* h.registrationCount()).toBe(4);
    }),
});
