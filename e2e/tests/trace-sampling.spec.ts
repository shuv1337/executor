import { expect, layer } from "@effect/vitest";
import { Effect, Option, Schedule } from "effect";
import { randomBytes, randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { Actors } from "../support/actors.ts";
import { Browser } from "../support/browser.ts";
import { waitForAppUrl } from "../support/app-pages.ts";
import { Api, body } from "../support/api.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { App } from "../support/contracts.ts";
import { Evidence, Telemetry } from "../support/evidence.ts";
import { Target } from "../support/platform.ts";
import { targetHosts } from "../support/role-hosts.ts";
import { withApps } from "../support/apps-release.ts";

const slowToolMs = 2000;

const source = `import { defineApp, query, object, router } from "apps";
export default defineApp({}, async () => ({ tools: router({
  fast: query({ input: object({}) }, async () => ({ ok: true })),
  slow: query({ input: object({}) }, async () => {
    await new Promise((resolve) => setTimeout(resolve, ${slowToolMs}));
    return { ok: true };
  }),
  fails: query({ input: object({}) }, async () => { throw new Error("sampling fixture failure"); }),
}) }));`;

const pageFiles = [
  {
    path: "package.json",
    content: JSON.stringify({
      dependencies: withApps({ react: "^19.2.0", "react-dom": "^19.2.0" }),
    }),
  },
  {
    path: "index.ts",
    content: `import { defineApp, query, object, string, array, router } from "apps";
export const list = query({ input: object({}), output: array(string()) }, async () => ["one"]);
export const fast = query({ input: object({}) }, async () => ({ ok: true }));
export default defineApp({}, { tools: router({ list, fast }) });`,
  },
  {
    path: "ui/index.html",
    content:
      '<!doctype html><html><head><title>Sampled page</title></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>',
  },
  {
    path: "ui/main.tsx",
    content: `import React from "react";
import { createRoot } from "react-dom/client";
import { array, string } from "apps";
import { createAppClient, queryReference } from "apps/client";
import { useAppQuery } from "apps/react";
import type { list } from "../index";
const client = createAppClient();
const items = client.queryAtom(queryReference<typeof list>("list"), {}, array(string()));
function App() {
  const { data, pending } = useAppQuery(items);
  return <main><p role="status">{pending ? "Loading" : "Ready"}</p><ul>{data?.map(text => <li key={text}>{text}</li>)}</ul></main>;
}
createRoot(document.getElementById("root")).render(<App />);`,
  },
];

const sampledTools = Effect.gen(function* () {
  const api = yield* Api,
    actors = yield* Actors,
    target = yield* Target;
  const prefix = `/api/organizations/${actors.organization.id}/apps`;
  const deployed = yield* api.request(actors.owner, "POST", `${prefix}/deploy`, {
    name: `Sampling ${randomUUID().slice(0, 8)}`,
    files: [
      { path: "package.json", content: JSON.stringify({ dependencies: withApps() }) },
      { path: "index.ts", content: source },
    ],
  });
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  const app = yield* body(App, deployed);
  yield* Effect.addFinalizer(() =>
    api.request(actors.owner, "DELETE", `${prefix}/${app.id}`).pipe(Effect.orDie),
  );

  return (tool: "fast" | "slow" | "fails", sampled: boolean) =>
    Effect.gen(function* () {
      const trace = randomBytes(16).toString("hex");
      const response = yield* actors.owner.send(
        "POST",
        `${prefix}/${app.id}/tools/call`,
        { tool, kind: "query", input: {} },
        {
          origin: targetHosts(target).browser,
          traceparent: `00-${trace}-${randomBytes(8).toString("hex")}-${sampled ? "01" : "00"}`,
        },
      );

      expect(response.status, `${tool}: ${JSON.stringify(response.body)}`).toBe(
        tool === "fails" ? 502 : 200,
      );
      if (tool === "fails") expect(response.body).toMatchObject({ _tag: "ToolCallFailed" });
      return trace;
    });
});

const delivered = (trace: string) =>
  Effect.gen(function* () {
    const telemetry = yield* Telemetry;
    return yield* telemetry.query(trace).pipe(
      Effect.filterOrFail(
        (found) => found.data.some(({ span }) => span.operationName === "sdk.tools.call"),
        () => `Trace ${trace} has not reached the collector`,
      ),
      Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 40 }),
    );
  });

const productRoot = (found: Effect.Success<ReturnType<typeof delivered>>) =>
  found.data.find(
    ({ span }) =>
      span.serviceName.startsWith("executor-") &&
      span.serviceName !== "executor-app" &&
      span.tags["executor.trace.parent_sampled"] !== undefined,
  )?.span;

layer(HostedLive, { excludeTestServices: true })("Trace sampling", (it) => {
  it.effect(scenarios.traceSampling.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const telemetry = yield* Telemetry,
          evidence = yield* Evidence;
        const call = yield* sampledTools;

        const unsampled = yield* call("fast", false);

        const requested = yield* call("fast", true);
        const requestedTrace = yield* delivered(requested);
        expect(
          requestedTrace.data.some(({ span }) => span.serviceName === "executor-app"),
          "the app isolate's spans are forwarded",
        ).toBe(true);
        expect(productRoot(requestedTrace)?.tags["executor.trace.sampled_by"]).toBeUndefined();

        const failed = yield* call("fails", false);
        const failedTrace = yield* delivered(failed);
        expect(
          failedTrace.data.find(({ span }) => span.operationName === "sdk.tools.call")?.span.status,
        ).toBe("error");
        expect(
          failedTrace.data.some(({ span }) => span.serviceName === "executor-app"),
          "a kept trace includes the app spans the product held",
        ).toBe(true);
        expect(productRoot(failedTrace)?.tags["executor.trace.sampled_by"]).toBe("error");

        const slow = yield* call("slow", false);
        const slowTrace = yield* delivered(slow);
        const slowRoot = productRoot(slowTrace);
        expect(slowRoot?.tags["executor.trace.sampled_by"]).toBe("slow");
        expect(slowRoot?.durationMs ?? 0).toBeGreaterThanOrEqual(1500);

        yield* delivered(yield* call("fast", true));
        const dropped = yield* telemetry.query(unsampled).pipe(Effect.option);
        yield* evidence.json("traces.json", {
          unsampled: Option.getOrUndefined(dropped),
          requested: requestedTrace,
          failed: failedTrace,
          slow: slowTrace,
        });
        expect(
          Option.match(dropped, { onNone: () => 0, onSome: (found) => found.data.length }),
          "the unsampled fast call recorded no spans",
        ).toBe(0);
      }),
    ),
  );

  it.effect(scenarios.traceSamplingAll.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const call = yield* sampledTools;

        const trace = yield* delivered(yield* call("fast", false));
        expect(trace.data.some(({ span }) => span.serviceName === "executor-app")).toBe(true);
        expect(productRoot(trace)?.tags["executor.trace.sampled_by"]).toBeUndefined();
      }),
    ),
  );
  it.effect(scenarios.traceSamplingAppPages.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api,
          actors = yield* Actors,
          browser = yield* Browser,
          telemetry = yield* Telemetry,
          evidence = yield* Evidence,
          target = yield* Target;
        const prefix = `/api/organizations/${actors.organization.id}/apps`;
        const deployed = yield* api.request(actors.owner, "POST", `${prefix}/deploy`, {
          name: `Sampled page ${randomUUID().slice(0, 8)}`,
          files: pageFiles,
        });
        expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
        const app = yield* body(App, deployed);
        yield* Effect.addFinalizer(() =>
          api.request(actors.owner, "DELETE", `${prefix}/${app.id}`).pipe(Effect.orDie),
        );
        const url = yield* waitForAppUrl(actors.owner, `${prefix}/${app.id}/ui`);
        yield* browser.login(actors.owner);

        const open = (step: string) =>
          browser.use(step, (page) =>
            Promise.all([
              page

                .waitForRequest((request) => request.url().endsWith("/_executor/api/subscribe"), {
                  timeout: 60_000,
                })
                .then((request) => request.headers()["traceparent"] ?? ""),
              page.goto(url),
            ]).then(([traceparent]) =>
              page
                .getByRole("status")
                .filter({ hasText: "Ready" })
                .waitFor()
                .then(() => traceparent),
            ),
          );
        const traceOf = (traceparent: string) =>
          traceparent.match(/^00-([a-f0-9]{32})-[a-f0-9]{16}-[a-f0-9]{2}$/)?.[1];

        const current = yield* open("Open the app page");
        expect(current, "the page propagates an unsampled trace").toMatch(/-00$/);

        yield* browser.use("Make the page's live query ask to be sampled", (page) =>
          page.route("**/_executor/api/subscribe", (route) =>
            route.continue({
              headers: {
                ...route.request().headers(),
                traceparent: (route.request().headers()["traceparent"] ?? "").replace(
                  /-[a-f0-9]{2}$/,
                  "-01",
                ),
              },
            }),
          ),
        );
        const older = yield* open("Reopen the page as an earlier client");

        yield* browser.use("Make the dashboard's reads ask to be sampled", (page) =>
          page.route("**/api/organizations/**", (route) =>
            route.continue({
              headers: {
                ...route.request().headers(),
                traceparent: (route.request().headers()["traceparent"] ?? "").replace(
                  /-[a-f0-9]{2}$/,
                  "-01",
                ),
              },
            }),
          ),
        );
        const dashboard = yield* browser.use("Open the dashboard", (page) =>
          Promise.all([
            page
              .waitForRequest(
                (request) =>
                  request.method() === "GET" && request.url().includes("/api/organizations/"),
                { timeout: 60_000 },
              )
              .then((request) => request.headers()["traceparent"] ?? ""),
            page.goto(targetHosts(target).browser),
          ]).then(([traceparent]) => traceparent),
        );
        const pageTraces = [traceOf(current), traceOf(older), traceOf(dashboard)];
        if (pageTraces.some((trace) => trace === undefined))
          return yield* Effect.die("The app page did not propagate a valid trace");
        yield* browser.use("Close the page so its live queries end", (page) =>
          page.goto("about:blank"),
        );

        const marker = randomBytes(16).toString("hex");
        const called = yield* actors.owner.send(
          "POST",
          `${prefix}/${app.id}/tools/call`,
          { tool: "fast", kind: "query", input: {} },
          {
            origin: targetHosts(target).browser,
            traceparent: `00-${marker}-${randomBytes(8).toString("hex")}-01`,
          },
        );
        expect(called.status, JSON.stringify(called.body)).toBe(200);
        yield* delivered(marker);
        const recorded = yield* Effect.forEach(pageTraces, (trace) =>
          telemetry.query(trace ?? "").pipe(
            Effect.option,
            Effect.map((found) =>
              Option.match(found, {
                onNone: () => [],
                onSome: (spans) =>
                  spans.data
                    .map(({ span }) => span)
                    .filter(({ serviceName }) => serviceName === "executor-selfhost"),
              }),
            ),
          ),
        );
        yield* evidence.json("page-traces.json", { pageTraces, recorded });

        expect(
          recorded.map((spans) =>
            spans
              .filter(({ operationName }) => !operationName.startsWith("http.server "))
              .map(({ operationName }) => operationName),
          ),
          "the server recorded none of the pages' work",
        ).toEqual([[], [], []]);
      }),
    ),
  );
});
