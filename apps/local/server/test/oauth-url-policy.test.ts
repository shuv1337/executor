import { expect } from "@effect/vitest";
import { localHost, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./oauth-url-policy.verifies.ts";

const FrameworkRelease = Schema.Struct({ version: Schema.String });
const DeployedApp = Schema.Struct({
  app: Schema.Struct({
    id: Schema.String,
    requirements: Schema.Struct({
      accounts: Schema.Record(Schema.String, Schema.Struct({ provider: Schema.String })),
    }),
  }),
});
const SetupFailure = Schema.Struct({
  _tag: Schema.Literal("OAuthSetupFailed"),
  reason: Schema.String,
  callbackUrl: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Struct({ stage: Schema.String })),
  message: Schema.String,
  recovery: Schema.Struct({
    action: Schema.String,
    instructions: Schema.String,
  }),
});

const staticOAuthSource = `import {
  defineApp,
  defineProvider,
  oauth2,
  object,
  query,
  router,
} from "apps";

const service = defineProvider({
  name: "Static OAuth",
  auth: {
    oauth: oauth2({
      authorizationUrl: "https://issuer.example.com/authorize",
      tokenUrl: "https://issuer.example.com/token",
      scopes: ["read"],
    }),
  },
});

export default defineApp(
  { user: { accounts: { service } } },
  async () => ({
    tools: router({
      ping: query({ input: object({}) }, async () => "ok"),
    }),
  }),
);
`;

const httpDiscoverSource = `import {
  defineApp,
  defineProvider,
  oauth2,
  object,
  query,
  router,
} from "apps";

const service = defineProvider({
  name: "HTTP Discover OAuth",
  auth: {
    oauth: oauth2({ discover: "http://issuer.example.com/mcp" }),
  },
});

export default defineApp(
  { user: { accounts: { service } } },
  async () => ({
    tools: router({
      ping: query({ input: object({}) }, async () => "ok"),
    }),
  }),
);
`;

const harness = Effect.gen(function* () {
  const host = yield* localHost;
  const client = yield* host.http();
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

  const deployProvider = (name: string, content: string) =>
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
            { path: "index.ts", content },
          ],
        }),
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const deployed = Schema.decodeUnknownSync(DeployedApp)(response.body);
      const provider = deployed.app.requirements.accounts["service"]?.provider;
      expect(provider).toBeDefined();
      return provider!;
    });

  const oauthSetup = (provider: string, redirectUri: string) =>
    call(
      HttpClientRequest.bodyJsonUnsafe(
        HttpClientRequest.post("/v1/account-connections/oauth/setup"),
        {
          owner: "local",
          provider,
          method: "oauth",
          redirectUri,
        },
      ),
    );

  return { host, deployProvider, oauthSetup };
});

tests(declarations, {
  "http-redirect-uri-explains-url-policy": () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const provider = yield* h.deployProvider("OAuth HTTP Redirect", staticOAuthSource);

      const refused = yield* h.oauthSetup(
        provider,
        "http://app.example.com/api/oauth/callback?extra=1",
      );
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      const failure = Schema.decodeUnknownSync(SetupFailure)(refused.body);
      expect(failure.reason).toBe("invalid_redirect");
      expect(failure.callbackUrl).toBe("http://app.example.com/api/oauth/callback");
      expect(failure.message).toContain("http://app.example.com");
      expect(failure.message).toContain("URL policy");
      expect(failure.recovery.action).toContain("EXECUTOR_URL_ALLOW_HTTP_ORIGINS");
      expect(failure.recovery.action).toContain('["http://app.example.com"]');
      expect(failure.recovery.instructions).toContain("EXECUTOR_URL_ALLOW_HTTP_ORIGINS");
      expect(failure.recovery.instructions).toContain('["http://app.example.com"]');
      expect(failure.recovery.instructions).toContain("HTTPS");

      const reserved = yield* h.oauthSetup(
        provider,
        "https://app.example.com/api/oauth/callback?state=reserved",
      );
      expect(reserved.status, JSON.stringify(reserved.body)).toBe(422);
      const malformed = Schema.decodeUnknownSync(SetupFailure)(reserved.body);
      expect(malformed.reason).toBe("invalid_redirect");
      expect(malformed.callbackUrl).toBeUndefined();
      expect(malformed.message).toContain("malformed or not allowed");
    }),

  "http-discovery-url-explains-url-policy": () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const provider = yield* h.deployProvider("OAuth HTTP Discover", httpDiscoverSource);

      const blocked = yield* h.oauthSetup(provider, `${h.host.baseUrl}/api/oauth/callback`);
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
      const failure = Schema.decodeUnknownSync(SetupFailure)(blocked.body);
      expect(failure.reason).toBe("discovery_blocked");
      expect(failure.cause).toEqual({ stage: "discover" });
      expect(failure.message).toContain("URL policy");
      expect(failure.recovery.action).toContain("EXECUTOR_URL_ALLOW_HTTP_ORIGINS");
      expect(failure.recovery.instructions).toContain("EXECUTOR_URL_ALLOW_HTTP_ORIGINS");
      expect(failure.recovery.instructions).toContain("HTTPS");
    }),
});
