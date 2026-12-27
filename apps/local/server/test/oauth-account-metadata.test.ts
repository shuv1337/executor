import { expect } from "@effect/vitest";
import { fixedAnswer, localHost, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./oauth-account-metadata.verifies.ts";

const FrameworkRelease = Schema.Struct({ version: Schema.String });
const DeployedApp = Schema.Struct({ app: Schema.Struct({ id: Schema.String }) });
const Connection = Schema.Struct({ id: Schema.String });
const Redirect = Schema.Struct({
  status: Schema.Literal("redirect"),
  authorizationUrl: Schema.String,
  redirectUri: Schema.String,
});
const AccountOAuthClient = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  maskedClientId: Schema.optionalKey(Schema.String),
  clientSource: Schema.Literals(["default", "registered", "custom", "cimd"]),
});
const AccountView = Schema.Struct({
  id: Schema.String,
  oauthClient: Schema.optionalKey(AccountOAuthClient),
  lastAuthorizedAt: Schema.optionalKey(Schema.String),
});
const DashboardDetail = Schema.Struct({
  account: AccountView,
});
const StoredClient = Schema.Struct({
  id: Schema.String,
  clientId: Schema.String,
  source: Schema.Literals(["registered", "metadata", "manual"]),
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
  secrets,
  string,
} from "apps";

const mail = defineProvider({
  name: "Mail",
  auth: {
    oauth: oauth2({
      issuer: ${JSON.stringify(issuerUrl)},
      authorizationUrl: ${JSON.stringify(`${issuerUrl}/authorize`)},
      tokenUrl: ${JSON.stringify(`${issuerUrl}/token`)},
      scopes: ["mail.read"],
      tokenEndpointAuthMethod: "client_secret_post",
    }),
  },
});

const billing = defineProvider({
  name: "Billing",
  auth: {
    apiKey: secrets({
      label: "API key",
      fields: object({ token: string() }),
    }),
  },
});

export default defineApp(
  { user: { accounts: { mail, billing } } },
  async ({ user: { accounts } }) => ({
    tools: router({
      read: query({ input: object({}) }, async () => ({
        token: accounts.mail.fields.access_token,
      })),
    }),
  }),
);
`;

const forbiddenAccountKeys = [
  "client_secret",
  "clientSecret",
  "access_token",
  "accessToken",
  "refresh_token",
  "refreshToken",
  "id_token",
  "idToken",
  "encryptedCredentials",
  "encrypted",
] as const;

const forbiddenEnvelopeKeys = [
  "client_secret",
  "clientSecret",
  "accessToken",
  "refresh_token",
  "refreshToken",
  "id_token",
  "idToken",
  "encryptedCredentials",
  "encrypted",
] as const;

const assertNoSecrets = (
  rawText: string,
  forbiddenValues: readonly string[],
  options: { readonly accountOnly?: boolean } = {},
) => {
  const keys = options.accountOnly === false ? forbiddenEnvelopeKeys : forbiddenAccountKeys;
  for (const key of keys) expect(rawText).not.toContain(`"${key}"`);
  for (const value of forbiddenValues) expect(rawText).not.toContain(value);
};

const setupHarness = Effect.gen(function* () {
  const host = yield* localHost;
  const client = yield* host.http();
  const issuer = yield* startFixedServer({}, { name: "oauth-metadata-issuer", recordBodies: true });

  const setTokens = (tokens: {
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly idToken?: string;
    readonly expiresIn?: number;
  }) =>
    issuer.answer(
      "/token",
      fixedAnswer(200, {
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresIn ?? 60,
        refresh_token: tokens.refreshToken,
        ...(tokens.idToken === undefined ? {} : { id_token: tokens.idToken }),
      }),
    );

  const call = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.flatMap((response) =>
        response.text.pipe(
          Effect.map((text) => ({
            status: response.status,
            text,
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
      expect(release.status, release.text).toBe(200);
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
      expect(response.status, response.text).toBe(200);
      return Schema.decodeUnknownSync(DeployedApp)(response.body).app.id;
    });

  const registerClient = (clientId: string, clientSecret: string) =>
    call(
      HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/oauth-clients"), {
        owner: "local",
        issuer: issuer.url,
        clientId,
        clientSecret,
      }),
    ).pipe(
      Effect.map((response) => {
        expect(response.status, response.text).toBe(200);
        return Schema.decodeUnknownSync(StoredClient)(response.body);
      }),
    );

  const connectOAuth = (
    appId: string,
    options: {
      readonly account?: string;
      readonly client:
        | { readonly id: string }
        | { readonly clientId: string; readonly clientSecret: string };
      readonly code: string;
    },
  ) =>
    Effect.gen(function* () {
      const created = yield* call(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/account-connections"), {
          owner: "local",
          target: { app: appId, requirement: "mail" },
          ...(options.account === undefined ? {} : { account: options.account }),
        }),
      );
      expect(created.status, created.text).toBe(200);
      const connection = Schema.decodeUnknownSync(Connection)(created.body).id;
      const started = yield* call(
        HttpClientRequest.bodyJsonUnsafe(
          HttpClientRequest.post("/v1/account-connections/oauth/start"),
          {
            connection,
            owner: "local",
            method: "oauth",
            redirectUri: `${host.baseUrl}/api/oauth/callback`,
            client: options.client,
          },
        ),
      );
      expect(started.status, started.text).toBe(200);
      const redirect = Schema.decodeUnknownSync(Redirect)(started.body);
      const state = new URL(redirect.authorizationUrl).searchParams.get("state");
      expect(state).not.toBeNull();
      const callback = new URL(redirect.redirectUri);
      callback.searchParams.set("state", state!);
      callback.searchParams.set("iss", issuer.url);
      callback.searchParams.set("code", options.code);
      const completed = yield* call(
        HttpClientRequest.bodyJsonUnsafe(
          HttpClientRequest.post("/v1/account-connections/oauth/complete"),
          {
            connection,
            owner: "local",
            callbackUrl: callback.href,
          },
        ),
      );
      expect(completed.status, completed.text).toBe(200);
      return Schema.decodeUnknownSync(AccountView)(completed.body).id;
    });

  const connectSecrets = (appId: string, token: string) =>
    Effect.gen(function* () {
      const created = yield* call(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/account-connections"), {
          owner: "local",
          target: { app: appId, requirement: "billing" },
        }),
      );
      expect(created.status, created.text).toBe(200);
      const connection = Schema.decodeUnknownSync(Connection)(created.body).id;
      const submitted = yield* call(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/account-connections/submit"), {
          connection,
          owner: "local",
          method: "apiKey",
          fields: { token },
        }),
      );
      expect(submitted.status, submitted.text).toBe(200);
      return Schema.decodeUnknownSync(AccountView)(submitted.body).id;
    });

  const getAccount = (accountId: string, owner = "local") =>
    call(
      HttpClientRequest.get(`/v1/accounts/${encodeURIComponent(accountId)}`).pipe(
        HttpClientRequest.setUrlParams({ owner }),
      ),
    );

  const getDashboardAccount = (accountId: string) =>
    call(HttpClientRequest.get(`/dashboard/api/accounts/${encodeURIComponent(accountId)}`));

  return {
    host,
    call,
    setTokens,
    createApp,
    registerClient,
    connectOAuth,
    connectSecrets,
    getAccount,
    getDashboardAccount,
  };
});

tests(declarations, {
  "registered-oauth-client-and-reauthorization": () =>
    Effect.gen(function* () {
      const h = yield* setupHarness;
      const appId = yield* h.createApp("OAuth Migration Visibility");

      const oldClientId = "123456789012-oldclient.apps.googleusercontent.com";
      const oldSecret = "GOCSPX-super-secret-old-value";
      const oldAccess = "ya29.access-secret-initial";
      const oldRefresh = "1//refresh-secret-initial";
      const oldIdToken = "eyJhbGciOiJSUzI1NiJ9.id-token-secret-initial";

      const oldClient = yield* h.registerClient(oldClientId, oldSecret);
      yield* h.setTokens({
        accessToken: oldAccess,
        refreshToken: oldRefresh,
        idToken: oldIdToken,
        expiresIn: 60,
      });

      const beforeFirstAuth = yield* h.host.clock.now;
      const accountId = yield* h.connectOAuth(appId, {
        client: { id: oldClient.id },
        code: "auth-code-1",
      });
      const afterFirstAuth = yield* h.host.clock.now;

      const apiInitial = yield* h.getAccount(accountId);
      expect(apiInitial.status, apiInitial.text).toBe(200);
      const parsedApiInitial = Schema.decodeUnknownSync(AccountView)(apiInitial.body);
      expect(parsedApiInitial.oauthClient).toEqual({
        maskedClientId: "1234....com",
        clientSource: "registered",
      });
      expect(parsedApiInitial.lastAuthorizedAt).toBeDefined();
      const firstAuthorizedMs = new Date(parsedApiInitial.lastAuthorizedAt!).getTime();
      expect(firstAuthorizedMs).toBeGreaterThanOrEqual(beforeFirstAuth);
      expect(firstAuthorizedMs).toBeLessThanOrEqual(afterFirstAuth);
      assertNoSecrets(apiInitial.text, [oldClientId, oldSecret, oldAccess, oldRefresh, oldIdToken]);

      const dashboardInitial = yield* h.getDashboardAccount(accountId);
      expect(dashboardInitial.status, dashboardInitial.text).toBe(200);
      const parsedDashInitial = Schema.decodeUnknownSync(DashboardDetail)(dashboardInitial.body);
      expect(parsedDashInitial.account.oauthClient).toEqual(parsedApiInitial.oauthClient);
      expect(parsedDashInitial.account.lastAuthorizedAt).toBe(parsedApiInitial.lastAuthorizedAt);
      assertNoSecrets(
        JSON.stringify(parsedDashInitial.account),
        [oldClientId, oldSecret, oldAccess, oldRefresh, oldIdToken],
        { accountOnly: true },
      );
      assertNoSecrets(
        dashboardInitial.text,
        [oldClientId, oldSecret, oldAccess, oldRefresh, oldIdToken],
        { accountOnly: false },
      );

      const billingSecret = "sk-live-billing-secret-value";
      yield* h.connectSecrets(appId, billingSecret);

      yield* h.host.clock.advance("61 seconds");
      const refreshedAccess = "ya29.access-secret-refreshed";
      const refreshedRefresh = "1//refresh-secret-refreshed";
      yield* h.setTokens({
        accessToken: refreshedAccess,
        refreshToken: refreshedRefresh,
        expiresIn: 60,
      });
      const toolCall = yield* h.call(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/tools/call"), {
          app: appId,
          tool: "read",
          input: {},
        }),
      );
      expect(toolCall.status, toolCall.text).toBe(200);
      expect(Schema.decodeUnknownSync(ToolCallOutput)(toolCall.body)).toEqual({
        status: "completed",
        value: { token: refreshedAccess },
      });

      const afterRefresh = yield* h.getAccount(accountId);
      expect(afterRefresh.status, afterRefresh.text).toBe(200);
      const parsedAfterRefresh = Schema.decodeUnknownSync(AccountView)(afterRefresh.body);
      expect(parsedAfterRefresh.lastAuthorizedAt).toBe(parsedApiInitial.lastAuthorizedAt);
      expect(parsedAfterRefresh.oauthClient).toEqual(parsedApiInitial.oauthClient);
      assertNoSecrets(afterRefresh.text, [
        oldClientId,
        oldSecret,
        refreshedAccess,
        refreshedRefresh,
      ]);

      yield* h.host.clock.advance("5 minutes");
      const newClientId = "987654321098-newclient.apps.googleusercontent.com";
      const newSecret = "GOCSPX-super-secret-replacement";
      const newAccess = "ya29.access-secret-replacement";
      const newRefresh = "1//refresh-secret-replacement";
      const newClient = yield* h.registerClient(newClientId, newSecret);
      yield* h.setTokens({
        accessToken: newAccess,
        refreshToken: newRefresh,
        expiresIn: 60,
      });

      const reconnectedId = yield* h.connectOAuth(appId, {
        account: accountId,
        client: { id: newClient.id },
        code: "auth-code-2",
      });
      expect(reconnectedId).toBe(accountId);

      const apiAfterReconnect = yield* h.getAccount(accountId);
      expect(apiAfterReconnect.status, apiAfterReconnect.text).toBe(200);
      const parsedReconnect = Schema.decodeUnknownSync(AccountView)(apiAfterReconnect.body);
      expect(parsedReconnect.oauthClient).toEqual({
        maskedClientId: "9876....com",
        clientSource: "registered",
      });
      expect(parsedReconnect.lastAuthorizedAt).toBeDefined();
      const secondAuthorizedMs = new Date(parsedReconnect.lastAuthorizedAt!).getTime();
      expect(secondAuthorizedMs).toBeGreaterThanOrEqual(firstAuthorizedMs + 5 * 60_000);
      assertNoSecrets(apiAfterReconnect.text, [
        oldClientId,
        oldSecret,
        newClientId,
        newSecret,
        newAccess,
        newRefresh,
      ]);

      const dashAfterReconnect = yield* h.getDashboardAccount(accountId);
      expect(dashAfterReconnect.status, dashAfterReconnect.text).toBe(200);
      const parsedDashReconnect = Schema.decodeUnknownSync(DashboardDetail)(
        dashAfterReconnect.body,
      );
      expect(parsedDashReconnect.account.oauthClient).toEqual(parsedReconnect.oauthClient);
      expect(parsedDashReconnect.account.lastAuthorizedAt).toBe(parsedReconnect.lastAuthorizedAt);
      assertNoSecrets(
        JSON.stringify(parsedDashReconnect.account),
        [oldClientId, oldSecret, newClientId, newSecret, newAccess, newRefresh],
        { accountOnly: true },
      );
      assertNoSecrets(
        dashAfterReconnect.text,
        [oldClientId, oldSecret, newClientId, newSecret, newAccess, newRefresh],
        { accountOnly: false },
      );
    }),

  "short-custom-clients-and-non-oauth-omission": () =>
    Effect.gen(function* () {
      const h = yield* setupHarness;
      const appId = yield* h.createApp("Short Client And Non-OAuth");

      const shortClientId = "short";
      const shortSecret = "secret-for-short-client";
      yield* h.setTokens({
        accessToken: "access-short-1",
        refreshToken: "refresh-short-1",
      });
      const shortAccountId = yield* h.connectOAuth(appId, {
        client: { clientId: shortClientId, clientSecret: shortSecret },
        code: "short-code",
      });
      const shortRes = yield* h.getAccount(shortAccountId);
      expect(shortRes.status, shortRes.text).toBe(200);
      const shortView = Schema.decodeUnknownSync(AccountView)(shortRes.body);
      expect(shortView.oauthClient).toEqual({
        maskedClientId: "***",
        clientSource: "custom",
      });
      expect(shortView.lastAuthorizedAt).toBeDefined();
      assertNoSecrets(shortRes.text, [
        shortClientId,
        shortSecret,
        "access-short-1",
        "refresh-short-1",
      ]);

      const mediumClientId = "client-xyz";
      const mediumSecret = "secret-for-medium-client";
      yield* h.setTokens({
        accessToken: "access-med-1",
        refreshToken: "refresh-med-1",
      });
      const mediumAccountId = yield* h.connectOAuth(appId, {
        client: { clientId: mediumClientId, clientSecret: mediumSecret },
        code: "med-code",
      });
      const mediumRes = yield* h.getAccount(mediumAccountId);
      expect(mediumRes.status, mediumRes.text).toBe(200);
      const mediumView = Schema.decodeUnknownSync(AccountView)(mediumRes.body);
      expect(mediumView.oauthClient).toEqual({
        maskedClientId: "***-xyz",
        clientSource: "custom",
      });
      assertNoSecrets(mediumRes.text, [
        mediumClientId,
        mediumSecret,
        "access-med-1",
        "refresh-med-1",
      ]);

      const apiKeySecret = "sk-live-secret-api-key-9999";
      const secretsAccountId = yield* h.connectSecrets(appId, apiKeySecret);
      const secretsApi = yield* h.getAccount(secretsAccountId);
      expect(secretsApi.status, secretsApi.text).toBe(200);
      expect(secretsApi.body).not.toHaveProperty("oauthClient");
      expect(secretsApi.body).not.toHaveProperty("lastAuthorizedAt");
      assertNoSecrets(secretsApi.text, [apiKeySecret]);

      const secretsDash = yield* h.getDashboardAccount(secretsAccountId);
      expect(secretsDash.status, secretsDash.text).toBe(200);
      const dashAccount = (secretsDash.body as { readonly account: Record<string, unknown> })
        .account;
      expect(dashAccount).not.toHaveProperty("oauthClient");
      expect(dashAccount).not.toHaveProperty("lastAuthorizedAt");
      assertNoSecrets(JSON.stringify(dashAccount), [apiKeySecret], { accountOnly: true });
      assertNoSecrets(secretsDash.text, [apiKeySecret], { accountOnly: false });

      const wrongOwner = yield* h.getAccount(shortAccountId, "other-owner");
      expect(wrongOwner.status, wrongOwner.text).toBe(404);
      expect(wrongOwner.text).not.toContain("oauthClient");
      expect(wrongOwner.text).not.toContain("lastAuthorizedAt");
    }),
});
