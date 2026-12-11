import { setupToken } from "../support/setup-token.ts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { Config, Effect, Fiber, FileSystem, Path, Schedule, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { appsManifest } from "../support/apps-release.ts";
import { collectorRequest, nativeSelfHost, socketRequest } from "../support/native-self-host.ts";
import { lockedNpmRegistry } from "../support/npm-registry.ts";
import { driver } from "../support/platform.ts";
import { freePort } from "../support/ports.ts";
import { scenarios } from "../test-plan.ts";

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });

const traceExport = (spans: number) => {
  const now = BigInt(Date.now()) * 1_000_000n;
  let traceId = hex(16);
  let rootId = hex(8);
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [attribute("service.name", "synthetic-load")] },
        scopeSpans: [
          {
            scope: { name: "synthetic" },
            spans: Array.from({ length: spans }, (_, index) => {
              if (index % 40 === 0) {
                traceId = hex(16);
                rootId = hex(8);
              }
              return {
                traceId,
                spanId: index % 40 === 0 ? rootId : hex(8),
                ...(index % 40 === 0 ? {} : { parentSpanId: rootId }),
                name: ["sql.execute", "storage.query", "http.server POST"][index % 3],
                kind: 1,
                startTimeUnixNano: String(now - 5_000_000n),
                endTimeUnixNano: String(now),
                attributes: [
                  attribute(
                    "db.query.text",
                    `select "id" from "records" where "id" = $1 -- ${hex(32)}`,
                  ),
                  attribute("synthetic.record.id", hex(20)),
                  attribute("synthetic.payload", hex(200)),
                ],
                status: { code: 1 },
              };
            }),
          },
        ],
      },
    ],
  });
};

const Ingested = Schema.Struct({ insertedSpans: Schema.Number });
const IngestStatus = Schema.Struct({
  store: Schema.Struct({ maxBytes: Schema.Number, retentionHours: Schema.Number }),
});
const DeliveredSpans = Schema.Struct({
  data: Schema.Array(Schema.Struct({ span: Schema.Struct({ serviceName: Schema.String }) })),
});

const collectorReady = (socket: string) =>
  collectorRequest(socket, "/api/health").pipe(
    Effect.flatMap(({ status }) =>
      status === 200 ? Effect.void : Effect.fail("The collector is starting"),
    ),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 }),
  );

const productHealth = (origin: string) =>
  driver("product health", () => {
    const started = performance.now();
    return fetch(`${origin}/health`).then((response) =>
      response
        .arrayBuffer()
        .then(() => ({ status: response.status, latency: performance.now() - started })),
    );
  });

const deliveredProductTrace = (origin: string, socket: string) =>
  Effect.gen(function* () {
    const traceId = hex(16);
    const metadata = yield* driver("traced product request", () =>
      fetch(`${origin}/.well-known/oauth-authorization-server`, {
        headers: { traceparent: `00-${traceId}-${hex(8)}-01` },
      }),
    );
    expect(metadata.status).toBe(200);
    yield* productSpans(socket, traceId).pipe(
      Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 40 }),
    );
    return traceId;
  });

const productSpans = (socket: string, traceId: string) =>
  Effect.gen(function* () {
    const response = yield* collectorRequest(socket, `/api/traces/${traceId}/spans`);
    if (response.status !== 200)
      return yield* Effect.fail(`The collector answered ${response.status}`);
    const trace = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DeliveredSpans))(
      response.text,
    ).pipe(Effect.mapError((error) => String(error)));
    if (!trace.data.some(({ span }) => span.serviceName === "executor-selfhost"))
      return yield* Effect.fail("The product span has not reached the collector");
    return trace;
  });

it.live(scenarios.selfHostNativeAppsPlatformSetting.title, () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const binary = yield* Config.String("EXECUTOR_E2E_NATIVE_HOST").pipe(
      Config.withDefault(path.resolve(".local/native-auth/executor-host")),
    );
    const directory = yield* fs.makeTempDirectoryScoped();
    const dataDirectory = path.join(directory, "data");
    const child = yield* processes.spawn(
      ChildProcess.make(binary, [], {
        extendEnv: false,
        env: {
          EXECUTOR_APPS_PLATFORM: "TRUE",
          EXECUTOR_DATA_DIR: dataDirectory,
          EXECUTOR_MOTEL_DATA_DIR: path.join(directory, "telemetry"),
          EXECUTOR_RUNTIME_DIR: path.join(directory, "no-runtime"),
        },
      }),
    );
    const [stderr, exitCode] = yield* Effect.all(
      [child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: 2 },
    );
    expect(exitCode, stderr).not.toBe(0);
    expect(stderr).toContain("EXECUTOR_APPS_PLATFORM must be true or false");
    expect(yield* fs.exists(dataDirectory)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(scenarios.selfHostNativeAppsBindings.title, () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const binary = yield* Config.String("EXECUTOR_E2E_NATIVE_HOST").pipe(
      Config.withDefault(path.resolve(".local/native-auth/executor-host")),
    );
    const original = path.resolve("apps/hosted/self-host/dist/workerd");
    for (const on of [false, true])
      yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* fs.makeTempDirectoryScoped();
          const runtime = path.join(directory, "runtime");
          yield* fs.makeDirectory(runtime);
          const template = on ? "product-with-apps-platform.capnp" : "product.capnp";
          for (const name of yield* fs.readDirectory(original)) {
            if (name !== template)
              yield* fs.symlink(path.join(original, name), path.join(runtime, name));
          }
          const normal = yield* fs.readFileString(path.join(original, template));
          const changed = on
            ? normal.replace('(name="APPS_HOST_DATA",service="apps-host-data"),', "")
            : normal.replace("bindings=[", 'bindings=[(name="APPS_HOST_AUTH",text="unexpected"),');
          expect(changed !== normal).toBe(true);
          yield* fs.writeFileString(path.join(runtime, template), changed);
          const port = String(yield* freePort);
          const child = yield* processes.spawn(
            ChildProcess.make(binary, [], {
              extendEnv: false,
              env: {
                PATH: process.env.PATH ?? "",
                HOST: "127.0.0.1",
                PORT: port,
                BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
                DO_NOT_TRACK: "1",
                EXECUTOR_APPS_PLATFORM: String(on),
                EXECUTOR_RUNTIME_DIR: runtime,
                EXECUTOR_DATA_DIR: path.join(directory, "data"),
                EXECUTOR_MOTEL_DATA_DIR: path.join(directory, "motel"),
              },
            }),
          );
          const refused = yield* child.stderr.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter((line) =>
              line.includes("requires all four apps-host bindings when on, and none when off"),
            ),
            Stream.runHead,
          );
          expect(refused._tag).toBe("Some");
        }),
      );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(scenarios.selfHostNativeTelemetry.title, () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* nativeSelfHost({
        EXECUTOR_TELEMETRY_MAX_STORE_MB: "256",
        EXECUTOR_TELEMETRY_RETENTION_HOURS: "24",
      });
      const exports = 3;
      const spans = 12_000;
      const body = traceExport(spans);
      expect(Buffer.byteLength(body)).toBeLessThan(16 * 1024 * 1024);
      yield* collectorReady(host.collectorSocket);
      const status = yield* collectorRequest(host.collectorSocket, "/api/ingest");
      expect(status.status).toBe(200);
      const { store } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(IngestStatus))(
        status.text,
      );
      expect(store).toEqual({ maxBytes: 256 * 1024 * 1024, retentionHours: 24 });
      let exporting = true;
      const health: number[] = [];
      const poll = yield* Effect.whileLoop({
        while: () => exporting,
        body: () =>
          productHealth(host.origin).pipe(
            Effect.tap(({ status }) =>
              status === 200 ? Effect.void : Effect.fail(`Product health returned ${status}`),
            ),
            Effect.tap(() => Effect.sleep("25 millis")),
          ),
        step: ({ latency }) => health.push(latency),
      }).pipe(Effect.forkScoped);
      const inserted = yield* Effect.forEach(
        Array.from({ length: exports }),
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const response = yield* collectorRequest(host.collectorSocket, "/v1/traces", body);

              expect(response.status, response.text.slice(0, 500)).toBe(200);
              const result = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Ingested))(
                response.text,
              );
              return result.insertedSpans;
            }),
          ),
        { concurrency: 1 },
      );

      yield* Effect.sleep("250 millis");
      exporting = false;

      yield* Fiber.join(poll).pipe(Effect.timeout("1 second"));
      expect(inserted).toEqual(Array.from({ length: exports }, () => spans));
      expect(health.length).toBeGreaterThan(0);

      expect(Math.max(...health)).toBeLessThan(750);

      yield* deliveredProductTrace(host.origin, host.collectorSocket);
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
);

it.live(scenarios.selfHostNativeTelemetryLifecycle.title, () =>
  Effect.scoped(
    Effect.gen(function* () {
      const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
      const host = yield* nativeSelfHost({});

      const collectors = processes
        .lines(
          ChildProcess.make("pgrep", [
            "-f",
            "--",
            `--data=${host.motelDirectory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
          ]),
        )
        .pipe(Effect.map((lines) => lines.filter((line) => line.trim() !== "").map(Number)));
      const onlyCollector = collectors.pipe(
        Effect.flatMap(([pid, ...others]) =>
          pid !== undefined && others.length === 0
            ? Effect.succeed(pid)
            : Effect.fail(`Expected one collector process, found ${[pid, ...others].join(", ")}`),
        ),
      );
      yield* collectorReady(host.collectorSocket);
      const retained = yield* deliveredProductTrace(host.origin, host.collectorSocket);
      const crashed = yield* onlyCollector;

      yield* Effect.sync(() => process.kill(crashed, "SIGKILL"));
      const exitedAt = yield* collectors.pipe(
        Effect.flatMap((pids) =>
          pids.includes(crashed)
            ? Effect.fail("The collector is still exiting")
            : Effect.succeed(performance.now()),
        ),
        Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 40 }),
      );
      yield* Effect.sleep("400 millis");
      expect(yield* collectors, "the 1s restart backoff has not elapsed").toEqual([]);
      expect((yield* productHealth(host.origin)).status).toBe(200);
      yield* collectorReady(host.collectorSocket);
      const restarted = yield* onlyCollector;
      expect(restarted).not.toBe(crashed);
      expect(
        performance.now() - exitedAt,
        "restart waits out the 1s backoff",
      ).toBeGreaterThanOrEqual(900);
      yield* productSpans(host.collectorSocket, retained);

      const held = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const pending = request(`${host.origin}/api/auth/oauth2/register`, {
            method: "POST",
            headers: { "content-type": "application/json", "content-length": "100000" },
          });
          pending.on("error", () => {});
          pending.write("{");
          return pending;
        }),
        (pending) => Effect.sync(() => pending.destroy()),
      );
      yield* Effect.sleep("500 millis");

      const signalled = performance.now();
      yield* Effect.sync(() => {
        process.kill(restarted, "SIGINT");
        process.kill(host.pid, "SIGINT");
      });
      yield* Effect.sleep("3500 millis");
      expect(yield* host.isRunning, "the product is still draining its request").toBe(true);
      expect(yield* collectors).toEqual([]);
      held.destroy();
      yield* host.exitCode.pipe(Effect.timeout("15 seconds"));
      expect(performance.now() - signalled, "the host's single stop deadline").toBeLessThan(15_000);
      expect(yield* collectors).toEqual([]);
      const refused = yield* collectorRequest(host.collectorSocket, "/api/health").pipe(
        Effect.as(false),
        Effect.orElseSucceed(() => true),
      );
      expect(refused, "the collector socket is closed after shutdown").toBe(true);
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
);

type NativeRequest = {
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: object;
};

const nativeRequest = (origin: string, options: NativeRequest) => {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  return request(new URL(options.path, origin), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...options.headers,
      ...(body === undefined
        ? {}
        : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
    },
  }).end(body);
};

const nativeReply = (origin: string, options: NativeRequest) =>
  driver(
    `${options.body === undefined ? "GET" : "POST"} ${new URL(options.path, origin).pathname}`,
    () =>
      new Promise<{ response: import("node:http").IncomingMessage; text: string }>(
        (resolve, reject) => {
          nativeRequest(origin, options)
            .once("error", reject)
            .once("response", (response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk: Buffer) => chunks.push(chunk));
              response.once("error", reject);
              response.once("end", () =>
                resolve({ response, text: Buffer.concat(chunks).toString("utf8") }),
              );
            });
        },
      ),
  );

const sessionCookies = (headers: import("node:http").IncomingHttpHeaders) =>
  (headers["set-cookie"] ?? []).map((cookie) => cookie.split(";")[0]).join("; ");

const streamEvent = <A>() => {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
};

const liveStream = (
  origin: string,
  options: NativeRequest,
  firstFrame: (text: string) => boolean,
) =>
  Effect.gen(function* () {
    const stream = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const outgoing = nativeRequest(origin, options);
        const ready = streamEvent<string>();
        const finished = streamEvent<void>();
        let ended = false;
        outgoing.once("error", (error) => {
          ready.resolve(String(error));
          ended = true;
          finished.resolve();
        });
        outgoing.once("response", (response) => {
          const media = response.headers["content-type"]?.split(";")[0];
          if (response.statusCode !== 200 || media !== "text/event-stream") {
            ready.resolve(`expected event stream, got ${response.statusCode} ${media}`);
            response.resume();
          } else {
            let text = "";
            response.setEncoding("utf8");
            const received = (chunk: string) => {
              text += chunk;
              if (firstFrame(text)) {
                ready.resolve("open");
                response.off("data", received);
                response.resume();
              }
            };
            response.on("data", received);
          }
          response.once("error", () => {});
          response.once("close", () => {
            ended = true;
            ready.resolve("stream closed before its first frame");
            finished.resolve();
          });
        });
        return { outgoing, ready: ready.promise, finished: finished.promise, ended: () => ended };
      }),
      ({ outgoing }) => Effect.sync(() => outgoing.destroy()),
    );
    const ready = yield* driver("wait for a stream frame", () => stream.ready).pipe(
      Effect.timeout("10 seconds"),
    );
    expect(ready, options.path).toBe("open");
    return stream;
  });

it.live(scenarios.selfHostNativeAppLimits.title, () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registry = yield* lockedNpmRegistry;
      const host = yield* nativeSelfHost({
        EXECUTOR_NPM_REGISTRY: `${registry.url}/`,
        EXECUTOR_SETUP_TOKEN: "",
      });
      const fs = yield* FileSystem.FileSystem;
      const token = yield* fs.readFileString(`${host.dataDirectory}/setup-token`);
      const paths = yield* Path.Path;
      const worker = paths.join(paths.dirname(host.collectorSocket), "apps.sock");
      for (const authorization of ["Bearer service-binding", `Bearer ${"0".repeat(64)}`]) {
        const refused = yield* socketRequest(worker, "/rpc", "{}", { authorization });
        expect(refused.status).toBe(401);
      }
      const send = (options: NativeRequest) => nativeReply(host.origin, options);
      const claim = () =>
        send({
          path: "/api/auth/self-host/setup",
          headers: { origin: host.origin },
          body: {
            name: "Operator",
            organizationName: "Auth limits",
            email: "operator@example.test",
            password: "Synthetic-owner-2026",
            setupToken: token,
          },
        });
      const setup = yield* claim();
      expect(setup.response.statusCode).toBe(200);
      expect((yield* claim()).response.statusCode).toBe(403);
      const owner = { origin: host.origin, cookie: sessionCookies(setup.response.headers) };
      expect((yield* host.register({})).status).toBe(201);
      const id = Schema.Struct({ id: Schema.String });
      const listed = yield* send({ path: "/api/auth/organization/list", headers: owner });
      const [org] = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.NonEmptyArray(id)),
      )(listed.text);
      const apps = `/api/organizations/${org.id}/apps`;
      const path = "/api/auth/self-host/register";
      const deploy = (name: string) =>
        Effect.gen(function* () {
          const deployed = yield* send({
            path: `${apps}/deploy`,
            headers: owner,
            body: {
              name,
              files: [
                appsManifest,
                {
                  path: "index.ts",
                  content: `
import { defineApp, number, object, query, router } from "apps";
export default defineApp({}, { tools: router({
  check: query({ input: object({ count: number() }) }, async (_, input) => {
    const codes = [];
    for (let i = 0; i < input.count; i++) {
      const reply = await fetch(${JSON.stringify(host.origin + path)}, {
        method: "POST", headers: { "content-type": "application/json", "x-executor-self-client": "127.0.0.1" }, body: "{}",
      });
      codes.push(reply.status);
    }
    return codes;
  }),
}) });`,
                },
              ],
            },
          });
          expect(deployed.response.statusCode).toBe(200);
          return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(id))(deployed.text);
        });
      const first = yield* deploy("First");
      const second = yield* deploy("Second");
      const call = (app: string, count: number) =>
        Effect.gen(function* () {
          const reply = yield* send({
            path: `${apps}/${app}/tools/call`,
            headers: owner,
            body: { tool: "check", kind: "query", input: { count } },
          });
          expect(reply.response.statusCode).toBe(200);
          return yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Array(Schema.Number)),
          )(reply.text);
        });
      expect(yield* call(first.id, 4)).toEqual([400, 400, 400, 429]);
      expect(yield* call(second.id, 1)).toEqual([400]);
      expect(
        (yield* send({ path, headers: { origin: host.origin }, body: {} })).response.statusCode,
      ).toBe(400);
    }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(NodeServices.layer)),
  ),
);

it.live(scenarios.selfHostNativeGracefulShutdown.title, () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const registry = yield* lockedNpmRegistry;
      const host = yield* nativeSelfHost({ EXECUTOR_NPM_REGISTRY: `${registry.url}/` });
      const send = (options: NativeRequest) => nativeReply(host.origin, options);
      const json = <S extends Schema.Top>(
        schema: S,
        reply: Effect.Success<ReturnType<typeof send>>,
      ) => {
        expect(reply.response.statusCode).toBe(200);
        return Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(reply.text);
      };
      const setup = yield* send({
        path: "/api/auth/self-host/setup",
        headers: { origin: host.origin },
        body: {
          name: "Shutdown Owner",
          email: "shutdown@example.test",
          password: "Synthetic-shutdown-password-123!",
          setupToken,
          organizationName: "Shutdown lab",
        },
      });
      expect(setup.response.statusCode).toBe(200);
      const owner = { origin: host.origin, cookie: sessionCookies(setup.response.headers) };
      const [organization] = yield* json(
        Schema.NonEmptyArray(Schema.Struct({ id: Schema.String })),
        yield* send({ path: "/api/auth/organization/list", headers: owner }),
      );
      const key = yield* json(
        Schema.Struct({ key: Schema.String }),
        yield* send({
          path: "/api/auth/api-key/create",
          headers: owner,
          body: { name: "Shutdown MCP" },
        }),
      );
      const apps = `/api/organizations/${organization.id}/apps`;
      const app = yield* json(
        Schema.Struct({ id: Schema.String }),
        yield* send({
          path: `${apps}/deploy`,
          headers: owner,
          body: {
            name: "Shutdown subscription",
            files: [
              appsManifest,
              {
                path: "index.ts",
                content: `import { defineApp, number, object, query, router } from "apps";
export const latest = query({ input: object({}), output: object({ count: number() }) }, async ({ sql }) =>
  sql.exec("SELECT COUNT(*) AS count FROM notes").one() as { count: number });
export default defineApp({}, { tools: router({ latest }) });`,
              },
              {
                path: "migrations/0001_notes.sql",
                content: "CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL);\n",
              },
              {
                path: "ui/index.html",
                content:
                  "<!doctype html><html><head><title>Shutdown</title></head><body></body></html>",
              },
            ],
          },
        }),
      );
      const appHost = yield* send({ path: `${apps}/${app.id}/ui`, headers: owner }).pipe(
        Effect.flatMap((reply) =>
          json(Schema.Struct({ status: Schema.String, url: Schema.NullOr(Schema.String) }), reply),
        ),
        Effect.flatMap(({ status, url }) =>
          status === "ready" && url !== null
            ? Effect.succeed(new URL(url).host)
            : Effect.fail("The app address is not ready"),
        ),
        Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 40 }),
      );
      const navigation = { accept: "text/html", "sec-fetch-mode": "navigate" };
      const redirectPath = (location: string | undefined) => {
        const url = new URL(location ?? "", host.origin);
        return `${url.pathname}${url.search}`;
      };
      const visit = yield* send({ path: "/", headers: { ...navigation, host: appHost } });
      expect(visit.response.statusCode).toBe(302);
      const approve = yield* send({
        path: redirectPath(visit.response.headers.location),
        headers: { ...navigation, cookie: owner.cookie },
      });
      expect(approve.response.statusCode).toBe(302);
      const signedIn = yield* send({
        path: redirectPath(approve.response.headers.location),
        headers: { ...navigation, host: appHost, cookie: sessionCookies(visit.response.headers) },
      });
      expect(signedIn.response.statusCode).toBe(302);
      const appSession = { host: appHost, cookie: sessionCookies(signedIn.response.headers) };
      const page = yield* send({ path: "/", headers: { ...navigation, ...appSession } });
      expect(page.response.statusCode).toBe(200);
      const context = /<script[^>]*id="executor-context"[^>]*>([^<]+)<\/script>/u.exec(page.text);
      const { version } = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
      )(context?.[1]);

      const subscription = yield* liveStream(
        host.origin,
        {
          path: "/_executor/api/subscribe",
          headers: { ...appSession, origin: `http://${appHost}`, accept: "text/event-stream" },
          body: { version, name: "latest", input: {} },
        },
        (text) => text.includes('"type":"snapshot"'),
      );
      const events = yield* liveStream(
        host.origin,
        {
          path: "/mcp",

          headers: {
            authorization: `Bearer ${key.key}`,
            "x-executor-organization": organization.id,
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "subscriptions/listen",
            accept: "application/json, text/event-stream",
          },
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "subscriptions/listen",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
              notifications: { toolsListChanged: true },
            },
          },
        },
        (text) => text.startsWith(":") || text.includes("data:"),
      );
      expect(events.ended(), "MCP is still streaming").toBe(false);
      expect(subscription.ended(), "the app is still subscribed").toBe(false);

      const signalled = performance.now();
      yield* Effect.sync(() => process.kill(host.pid, "SIGTERM"));

      const exitCode = yield* host.exitCode.pipe(Effect.timeout("25 seconds"));
      const elapsed = performance.now() - signalled;
      yield* driver("both streams ended", () =>
        Promise.all([events.finished, subscription.finished]),
      ).pipe(Effect.timeout("1 second"));
      const log = yield* fs.readFileString(`${host.dataDirectory}/../server.log`);
      yield* Effect.log(
        `SIGTERM to host exit: ${Math.round(elapsed)}ms, exit code ${exitCode}, log at ${host.dataDirectory}/../server.log`,
      );

      const drainGraceMs = 10_000;
      expect
        .soft(elapsed, "POST streams get the drain window")
        .toBeGreaterThanOrEqual(drainGraceMs - 1_000);
      expect.soft(elapsed, "SIGTERM to host exit").toBeLessThanOrEqual(drainGraceMs + 5_000);
      expect.soft(exitCode).toBe(0);
      expect.soft(log).not.toMatch(/killed|ReverseProxy read error/u);
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
);
