import { expect } from "@effect/vitest";
import {
  fixedAnswer,
  localHost,
  resetAlways,
  startOneRequestServer,
  startFixedServer,
  tests,
} from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./account-diagnostics.verifies.ts";

const Resource = Schema.Struct({ id: Schema.String });
const Deployed = Schema.Struct({
  app: Schema.Struct({
    id: Schema.String,
    requirements: Schema.Struct({
      accounts: Schema.Struct({ service: Schema.Struct({ provider: Schema.String }) }),
    }),
  }),
});

const source = (
  url: string,
  reset: string,
) => `import { defineApp, defineProvider, object, ProviderError, router, secrets, string } from "apps";
const service = defineProvider({
  name: "Check service",
  hosts: ["allowed.example.com"],
  auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) },
  async health({ account, fetch }) {
    const url = ${JSON.stringify(url)};
    const response = await fetch(url);
    if (response.status === 401) throw new ProviderError({ reason: "unauthorized", status: 401 });
    if (response.status === 503) throw new ProviderError({ reason: "unavailable" });
    if (!response.ok) throw new Error("Check failed at " + url + ": " + await response.text());
    const { mode } = await response.json();
    if (mode === "blocked" || mode === "reset") {
      try {
        if (mode === "reset") await fetch(${JSON.stringify(reset)});
        else await fetch(url + "/blocked", { headers: { authorization: "Bearer " + account.fields.token } });
      } catch {
        throw new Error("Could not reach the API");
      }
      throw new Error("Expected a refusal");
    }
    if (mode === "unknown") throw new Error("Authorization: Bearer other-secret at 10.0.0.1");
    return { accountInfo: { displayName: "Member" } };
  },
});
export default defineApp({ user: { accounts: { service } } }, { tools: router({}) });`;

tests(declarations, {
  "safe-failures": () =>
    Effect.gen(function* () {
      const host = yield* localHost;
      const client = yield* host.http();
      const service = yield* startFixedServer({ "/check": { mode: "ok" } }, { name: "health" });
      const reset = yield* startOneRequestServer({ "/reset": resetAlways });
      const request = (input: HttpClientRequest.HttpClientRequest) =>
        client.execute(input).pipe(
          Effect.flatMap((response) =>
            Effect.map(response.text, (text) => {
              expect(response.status, text).toBe(200);
              return JSON.parse(text) as unknown;
            }),
          ),
          Effect.scoped,
          Effect.orDie,
        );
      const post = (url: string, body: unknown) =>
        request(HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(url), body));
      const { version } = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String }))(
        yield* request(HttpClientRequest.get("/api/framework/release")),
      );
      const { app } = Schema.decodeUnknownSync(Deployed)(
        yield* post("/v1/apps/deploy", {
          owner: "local",
          name: "Health",
          files: [
            { path: "index.ts", content: source(service.url + "/check", reset.url + "/reset") },
            {
              path: "package.json",
              content: JSON.stringify({
                name: "health",
                private: true,
                type: "module",
                dependencies: { apps: version },
              }),
            },
          ],
        }),
      );
      const credentials = { method: "key", fields: { token: "synthetic-key" } };
      const connection = Schema.decodeUnknownSync(Resource)(
        yield* post("/v1/account-connections", {
          owner: "local",
          target: { app: app.id, requirement: "service", scope: "user" },
        }),
      );
      const account = Schema.decodeUnknownSync(Resource)(
        yield* post("/v1/account-connections/submit", {
          connection: connection.id,
          ...credentials,
          label: "Member",
        }),
      );
      const path = `/v1/accounts/${account.id}/health`;
      const check = () => post(path, { apps: [app.id] });
      const preflight = () =>
        post(`/v1/apps/${app.id}/credential-checks`, {
          provider: app.requirements.accounts.service.provider,
          ...credentials,
        });
      const body = { message: "Authorization: Bearer body-secret at private.example.com" };
      for (const [answer, status, message] of [
        [{ mode: "blocked" }, "check_failed", "Executor blocked the request (egress_blocked)."],
        [
          { mode: "reset" },
          "check_failed",
          "The connection was refused, reset or closed (connection_lost).",
        ],
        [fixedAnswer(403, body), "check_failed", "The service answered HTTP 403."],
        [fixedAnswer(503, body), "upstream_unavailable", "The service answered HTTP 503."],
        [fixedAnswer(401, body), "credentials_rejected", "The service answered HTTP 401."],
        [{ mode: "unknown" }, "check_failed", "The check failed."],
      ] as const) {
        yield* service.answer("/check", answer);
        expect(yield* preflight()).toEqual({ status, message, info: null });
        const expected = {
          account: account.id,
          info: null,
          infoCheckedAt: null,
          apps: [
            {
              app: app.id,
              checkable: true,
              check: { status, current: true, checkedAt: expect.any(String), message },
            },
          ],
        };
        expect(yield* check()).toEqual(expected);
        expect(
          yield* request(HttpClientRequest.get(path + "?apps=" + JSON.stringify([app.id]))),
        ).toEqual(expected);
      }
      yield* service.answer("/check", { mode: "ok" });
      expect(yield* preflight()).toEqual({ status: "healthy", info: { displayName: "Member" } });
      expect(yield* check()).toEqual({
        account: account.id,
        info: { displayName: "Member" },
        infoCheckedAt: expect.any(String),
        apps: [
          {
            app: app.id,
            checkable: true,
            check: { status: "healthy", current: true, checkedAt: expect.any(String) },
          },
        ],
      });
      expect(yield* service.requested).not.toContain("/check/blocked");
    }),
});
