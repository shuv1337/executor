import { setupToken } from "../support/setup-token.ts";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { request as httpRequest } from "node:http";
import { Api, body, SessionClients } from "../support/api.ts";
import { helloIndex } from "../support/app-authoring.ts";
import { appsManifest } from "../support/apps-release.ts";
import { builtInPageFiles, servedBuiltInPage } from "../support/built-in-page-app.ts";
import { TestLive, withCase } from "../support/case.ts";
import { App, Organization } from "../support/contracts.ts";
import { startFreshSelfHost } from "../support/managed-server.ts";
import { Target } from "../support/platform.ts";
import { scenarios } from "../test-plan.ts";

const Organizations = Schema.NonEmptyArray(Organization);
const Location = Schema.Struct({ status: Schema.Literal("ready"), url: Schema.String });
const HostFacts = Schema.Struct({ format: Schema.Literal("next"), address: Location });

const publicOrigin = "http://executor.example.test";
const appBase = "https://apps.example.test";

layer(TestLive, { excludeTestServices: true })("App UI with a default organization", (it) => {
  it.effect(scenarios.appUiDefaultOrganization.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const target = yield* Target;
        const origin = yield* startFreshSelfHost(target, {
          BETTER_AUTH_URL: publicOrigin,
          EXECUTOR_APP_UI_BASE_URL: appBase,
          EXECUTOR_APP_UI_HOST_FORMAT: "flat",
          EXECUTOR_APP_UI_DEFAULT_ORGANIZATION: "executor",
          EXECUTOR_APPS_PLATFORM: "true",
        });
        const api = yield* Api.pipe(
          Effect.provide(Layer.fresh(Api.layer)),
          Effect.provide(Layer.fresh(SessionClients.layer)),
          Effect.provideService(Target, { ...target, metadata: { ...target.metadata, origin } }),
        );
        const owner = yield* api.session();
        const request = (method: "GET" | "POST", path: string, data?: unknown) =>
          api.request(owner, method, path, data, { origin: publicOrigin });
        expect(
          (yield* request("POST", "/api/auth/self-host/setup", {
            name: "Proxy Owner",
            email: "proxy-owner@example.test",
            password: "Synthetic-proxy-password-123!",
            setupToken,
            organizationName: "Proxy lab",
          })).status,
        ).toBe(200);
        const [organization] = yield* body(
          Organizations,
          yield* request("GET", "/api/auth/organization/list"),
        );

        expect(organization.slug).toBe("executor");
        const prefix = `/api/organizations/${organization.id}`;
        const deployed = yield* request("POST", `${prefix}/apps/deploy`, {
          name: "Notes",
          files: [
            { path: "index.ts", content: helloIndex },
            appsManifest,
            { path: "ui/index.html", content: "<!doctype html><title>Notes</title><h1>Notes</h1>" },
          ],
        });
        expect(deployed.status).toBe(200);
        const app = yield* body(App, deployed);
        const location = yield* request("GET", `${prefix}/apps/${app.id}/ui`);
        expect(location.status).toBe(200);
        const bareHost = `${app.slug}.apps.example.test`;
        expect(yield* body(Location, location)).toEqual({
          status: "ready",
          url: `https://${bareHost}`,
        });

        const page = (host: string, path = "/") =>
          Effect.callback<{ status: number; body: string; location: string }>((resume) => {
            const sent = httpRequest(new URL(path, origin), { headers: { host } }, (response) => {
              let body = "";
              response.setEncoding("utf8");
              response.on("data", (chunk: string) => (body += chunk));
              response.on("end", () =>
                resume(
                  Effect.succeed({
                    status: response.statusCode ?? 0,
                    body,
                    location: response.headers.location ?? "",
                  }),
                ),
              );
            });
            sent.on("error", (error) => resume(Effect.die(error)));
            sent.end();
          });

        expect(yield* page(bareHost)).toEqual({
          status: 403,
          body: "App unavailable.",
          location: "",
        });

        const refused = { status: 404, body: "", location: "" };
        expect(yield* page(`${app.slug}--${organization.slug}.apps.example.test`)).toEqual(refused);
        expect(yield* page(`${app.slug}.${organization.slug}.apps.example.test`)).toEqual(refused);

        const second = yield* body(
          Organization,
          yield* request("POST", "/api/auth/organization/create", {
            name: "Second team",
            slug: "second-team",
            keepCurrentActiveOrganization: true,
          }),
        );
        for (const team of [organization, second]) {
          const isDefault = team.id === organization.id;
          const apps = `/api/organizations/${team.id}/apps`;
          const deployResponse = yield* request("POST", `${apps}/deploy`, {
            name: "Next notes",
            files: builtInPageFiles({
              path: "package.json",
              content: JSON.stringify({
                name: "next-notes",
                private: true,
                type: "module",
                dependencies: {
                  apps: isDefault ? "2.0.0-next.4" : "2.0.0-next.4.shuv.1",
                  effect: "4.1.6",
                },
              }),
            }),
          });
          expect(deployResponse.status, JSON.stringify(deployResponse.body)).toBe(200);
          const next = yield* body(App, deployResponse);
          const facts = yield* body(HostFacts, yield* request("GET", `${apps}/${next.id}/host`));
          const host = `${next.slug}${isDefault ? "" : `--${team.slug}`}.apps.example.test`;
          expect(facts.address).toEqual({
            status: "ready",
            url: `https://${host}`,
          });
          const served = yield* servedBuiltInPage((path) =>
            Effect.map(page(host, path), (response) => {
              expect(response.status, path).toBe(200);
              return response.body;
            }),
          );
          expect(served.html).toContain("Built in by Executor");
          expect(served.js).toContain("Drawn by the built-in build");
          expect(served.css).toContain("text-emerald-700");
          const surface = /["'](\/assets\/surface-[^"']+\.js)["']/u.exec(served.js)?.[1];
          expect(surface).toBeDefined();
          const chunk = yield* page(host, surface!);
          expect(chunk.status).toBe(200);
          expect(chunk.body).toContain("react");
        }
      }),
    ),
  );
});
