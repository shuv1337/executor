import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const migrate = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* processes.spawn(
      ChildProcess.make("node", ["apps/hosted/cloud/src/migrate.ts"], {
        env: {
          PATH: process.env.PATH ?? "",
          DATABASE_URL: "postgres://nobody:nothing@127.0.0.1:9/none",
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
    "Cloud's migration refuses the app host's tables on production, on an unknown stage and on any stage that is not a test stage, by the deploy's own refusal and before it touches a database",
    () =>
      Effect.gen(function* () {
        for (const [stage, env] of [
          ["v2", { EXECUTOR_APPS_PLATFORM: "true", ALCHEMY_STAGE: "v2" }],
          ["unknown", { EXECUTOR_APPS_PLATFORM: "true" }],
          ["staging", { EXECUTOR_APPS_PLATFORM: "true", ALCHEMY_STAGE: "staging" }],
        ] as const) {
          const refused = yield* migrate(env);
          expect(refused.exitCode, refused.output).not.toBe(0);
          expect(refused.output).toContain(refusal(stage));
        }
        const allowed = yield* migrate({ ALCHEMY_STAGE: "v2" });
        expect(allowed.exitCode, allowed.output).not.toBe(0);
        expect(allowed.output).not.toContain("New-format apps on Cloud are built on test stages");
      }),
    120_000,
  );

  it.effect(
    "Cloud refuses app-host migrations on a test stage even with its own database marker",
    () =>
      Effect.gen(function* () {
        const refused = yield* migrate({
          EXECUTOR_APPS_PLATFORM: "true",
          ALCHEMY_STAGE: "test-e2e-tables3",
          TEST_STAGE_DATABASE_FOR: "test-e2e-tables3",
        });
        expect(refused.exitCode, refused.output).not.toBe(0);
        expect(refused.output).toContain(
          "EXECUTOR_APPS_PLATFORM is unavailable in this fork until issue #138",
        );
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
