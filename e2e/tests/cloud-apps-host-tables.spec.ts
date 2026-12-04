import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { randomUUID } from "node:crypto";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { startCloudPostgres } from "../support/cloud-postgres.ts";
import { reservedPort } from "../support/ports.ts";

const migrate = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* processes.spawn(
      ChildProcess.make("node", ["apps/hosted/cloud/src/migrate.ts"], {
        env: {
          PATH: process.env.PATH ?? "",
          DATABASE_URL: "postgres://nobody:nothing@127.0.0.1:9/none",
          GOOGLE_CLIENT_ID: "migration-test",
          GOOGLE_CLIENT_SECRET: "migration-test",
          GITHUB_CLIENT_ID: "migration-test",
          GITHUB_CLIENT_SECRET: "migration-test",
          BETTER_AUTH_SECRET: "migration-test-secret-for-a-disposable-database",
          ...env,
        },
        extendEnv: false,
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { exitCode, output: `${stdout}\n${stderr}` };
  }).pipe(Effect.scoped);

const refusal = (stage: string) =>
  `EXECUTOR_APPS_PLATFORM is set on stage "${stage}". New-format apps on Cloud are built on test stages and in local development only`;

layer(NodeServices.layer, { excludeTestServices: true })("Cloud app host tables", (it) => {
  it.effect(
    "Cloud's migration refuses unnamed production, unknown and non-test app host stages before it touches a database",
    () =>
      Effect.gen(function* () {
        for (const [stage, env] of [
          ["unknown", { EXECUTOR_APPS_PLATFORM: "true" }],
          ["staging", { EXECUTOR_APPS_PLATFORM: "true", ALCHEMY_STAGE: "staging" }],
        ] as const) {
          const refused = yield* migrate(env);
          expect(refused.exitCode, refused.output).not.toBe(0);
          expect(refused.output).toContain(refusal(stage));
        }
        const unnamed = yield* migrate({ EXECUTOR_APPS_PLATFORM: "true", ALCHEMY_STAGE: "v2" });
        expect(unnamed.exitCode, unnamed.output).not.toBe(0);
        expect(unnamed.output).toContain(
          "on for production without EXECUTOR_APPS_PLATFORM_ORGANIZATIONS",
        );
        const allowed = yield* migrate({ ALCHEMY_STAGE: "v2" });
        expect(allowed.exitCode, allowed.output).not.toBe(0);
        expect(allowed.output).not.toContain("New-format apps on Cloud are built on test stages");
      }),
    120_000,
  );

  it.effect(
    "Named production migrates a fresh database and refuses to switch off while it holds a new-format app",
    () =>
      Effect.gen(function* () {
        const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "executor-cloud-rollout-" });
        const container = `executor-cloud-rollout-${randomUUID()}`;
        const port = yield* reservedPort;
        const password = randomUUID();
        const dockerHost = (yield* processes.string(
          ChildProcess.make("docker", [
            "context",
            "inspect",
            "--format",
            "{{.Endpoints.docker.Host}}",
          ]),
        )).trim();
        expect(dockerHost.startsWith("unix://") || dockerHost.startsWith("npipe://")).toBe(true);
        yield* startCloudPostgres({
          container,
          databasePort: port,
          databasePassword: password,
          log: `${directory}/postgres.log`,
          dockerEnv: {
            PATH: process.env.PATH ?? "",
            DOCKER_HOST: dockerHost,
            DOCKER_CONFIG: directory,
          },
        });
        const base = {
          ALCHEMY_STAGE: "v2",
          BETTER_AUTH_URL: "https://rollout.example.invalid",
          DATABASE_URL: `postgres://executor:${password}@127.0.0.1:${port}/executor`,
        };
        const on = {
          ...base,
          EXECUTOR_APPS_PLATFORM: "true",
          EXECUTOR_APPS_PLATFORM_ORGANIZATIONS: "named",
          EXECUTOR_APPS_SETTINGS_KEY: "ab".repeat(32),
        };
        const sql = (statement: string) =>
          processes.string(
            ChildProcess.make("docker", [
              "--host",
              dockerHost,
              "exec",
              container,
              "psql",
              "-XAt",
              "-v",
              "ON_ERROR_STOP=1",
              "-U",
              "executor",
              "-d",
              "executor",
              "-c",
              statement,
            ]),
          );
        const first = yield* migrate(on);
        expect(first.exitCode, first.output).toBe(0);
        yield* sql(`insert into executor_apps (id, code, owner, name, created_at, slug)
          values ('test-app', 'test-code', 'organization:named', 'Test', now(), 'test');
          insert into apps_host_formats (app, format) values ('test-app', 'apps-host')`);
        const off = yield* migrate(base);
        expect(off.exitCode, off.output).not.toBe(0);
        expect(off.output).toContain("off for production while 1 new-format app exists");
        const again = yield* migrate(on);
        expect(again.exitCode, again.output).toBe(0);
        expect(
          (yield* sql("select format from apps_host_formats where app = 'test-app'")).trim(),
        ).toBe("apps-host");
      }).pipe(Effect.scoped),
    120_000,
  );

  it.effect(
    "Cloud permits app-host migrations on a test stage only with its own database marker",
    () =>
      Effect.gen(function* () {
        const refused = yield* migrate({
          EXECUTOR_APPS_PLATFORM: "true",
          ALCHEMY_STAGE: "test-e2e-tables3",
          TEST_STAGE_DATABASE_FOR: "test-e2e-other",
        });
        expect(refused.exitCode, refused.output).not.toBe(0);
        expect(refused.output).toContain(
          "only in the preview database its own deploy gives this migration",
        );
        const allowed = yield* migrate({
          EXECUTOR_APPS_PLATFORM: "true",
          ALCHEMY_STAGE: "test-e2e-tables3",
          TEST_STAGE_DATABASE_FOR: "test-e2e-tables3",
        });
        expect(allowed.exitCode, allowed.output).not.toBe(0);
        expect(allowed.output).toMatch(/ECONNREFUSED|connection refused/i);
      }),
    120_000,
  );

  it.effect(
    "on a test stage, Cloud's migration takes the setting only as exactly true or false, the values the Worker bundles read the same way, and refuses any other spelling before it touches a database",
    () =>
      Effect.gen(function* () {
        for (const value of ["1", "on", "yes", "y", "TRUE", " true", "true "]) {
          const refused = yield* migrate({
            EXECUTOR_APPS_PLATFORM: value,
            ALCHEMY_STAGE: "test-e2e-tables2",
            TEST_STAGE_DATABASE_FOR: "test-e2e-tables2",
          });
          expect(refused.exitCode, refused.output).not.toBe(0);
          expect(refused.output, JSON.stringify(value)).toContain(
            `EXECUTOR_APPS_PLATFORM is ${JSON.stringify(value)}; it must be exactly "true" or "false", or unset.`,
          );
        }
        for (const value of ["false", ""]) {
          const allowed = yield* migrate({
            EXECUTOR_APPS_PLATFORM: value,
            ALCHEMY_STAGE: "test-e2e-tables2",
            TEST_STAGE_DATABASE_FOR: "test-e2e-tables2",
          });
          expect(allowed.exitCode, allowed.output).not.toBe(0);
          expect(allowed.output).not.toContain("it must be exactly");
        }
      }),
    120_000,
  );
});
