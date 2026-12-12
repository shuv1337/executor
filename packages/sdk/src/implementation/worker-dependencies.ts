import {
  installDependencies,
  registryDependencyProblem,
  type InMemoryFileSystem,
} from "@cloudflare/worker-bundler";
import { captureTelemetry } from "@executor-js/telemetry";
import { Effect, Schema, Semaphore } from "effect";
import type { WorkerHost } from "./worker-build.ts";
import type { Plugin } from "esbuild";
import { boundBuildMessage, describeBuildCause, RuntimeBuildFailed } from "../contracts/runtime.ts";
import { safeRegistryBuildFailure } from "../contracts/registry-build-failure.ts";
import tailwind from "tailwindcss/package.json" with { type: "json" };
import { withoutUrlSecrets } from "@executor-js/utils/url-policy";

const Package = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const maximumPackages = 1_000;

export const workerDependencies = (
  filesystem: InMemoryFileSystem,
  host: WorkerHost,
  signal: AbortSignal,
  report: (stage: "dependencies" | "compile") => void,
) =>
  Effect.gen(function* () {
    const registry = host.registry?.replace(/\/+$/u, "");
    const manifest = filesystem.read("package.json");
    const dependencies =
      manifest === null
        ? {}
        : ((yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Package))(manifest))
            .dependencies ?? {});
    const invalid = (message: string) =>
      new RuntimeBuildFailed({
        stage: "dependencies",
        location: { file: "package.json" },
        message,
      });
    if (Object.keys(dependencies).length > maximumPackages)
      return yield* invalid(`An app may declare at most ${maximumPackages} dependencies.`);
    for (const [name, version] of Object.entries(dependencies)) {
      const problem = registryDependencyProblem(name, version);
      if (problem !== undefined)
        return yield* invalid(`Invalid package.json dependency: ${problem}.`);
    }
    const usage = { packages: 0, downloadBytes: 0, unpackedBytes: 0, entries: 0 };
    const installLock = yield* Semaphore.make(1);
    const { context } = yield* captureTelemetry;
    const install = (name: string, version: string, transitive = true) =>
      installLock.withPermits(1)(
        Effect.gen(function* () {
          if (filesystem.read(`node_modules/${name}/package.json`) !== null) return;
          report("dependencies");
          const result = yield* Effect.tryPromise({
            try: () =>
              installDependencies(
                {
                  read: (path) =>
                    path === "package.json"
                      ? JSON.stringify({ dependencies: { [name]: version } })
                      : filesystem.read(path),
                  write: (path, value) => filesystem.write(path, value),
                  delete: (path) => filesystem.delete(path),
                  list: (prefix) => filesystem.list(prefix),
                  flush: () => filesystem.flush(),
                },
                {
                  transitive,
                  limits: { packages: maximumPackages },
                  usage,
                  signal,
                  ...(registry === undefined ? {} : { registry }),
                },
              ),
            catch: (cause) =>
              new RuntimeBuildFailed({
                stage: "dependencies",
                dependency: name,
                message: boundBuildMessage(
                  withoutUrlSecrets(
                    `Installing ${name}@${version} failed: ${describeBuildCause(cause)}`,
                  ),
                ),
              }),
          });
          report("compile");
          if (
            result.warnings.length > 0 ||
            filesystem.read(`node_modules/${name}/package.json`) === null
          )
            return yield* new RuntimeBuildFailed({
              stage: "dependencies",
              dependency: name,
              ...safeRegistryBuildFailure(result.failure),
              message: boundBuildMessage(
                withoutUrlSecrets(
                  result.warnings.length > 0
                    ? `Installing ${name}@${version} failed: ${result.warnings.join("; ")}`
                    : `Installing ${name}@${version} did not produce node_modules/${name}/package.json.`,
                ),
              ),
            });
          yield* Effect.annotateCurrentSpan({
            "executor.build.installed_packages": result.installed.length,
          });
        }).pipe(Effect.withSpan("runtime.cloud.dependencies")),
      );
    let importFailure: RuntimeBuildFailed | undefined;
    const installImport = (name: string, version: string, transitive?: boolean) =>
      Effect.runPromiseWith(context)(
        install(name, version, transitive).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              importFailure ??= error;
            }),
          ),
        ),
        { signal },
      );
    const plugin: Plugin = {
      name: "executor-imported-dependencies",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, async (args) => {
          if (args.path === "apps" || args.path.startsWith("apps/")) return undefined;
          if (
            args.kind === "import-rule" &&
            (args.path === "tailwindcss" || args.path.startsWith("tailwindcss/"))
          ) {
            await installImport("tailwindcss", tailwind.version, false);
            return undefined;
          }
          const parts = args.path.split("/");
          const name = args.path.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
          if (name === undefined || !Object.hasOwn(dependencies, name)) return undefined;
          const version = dependencies[name];
          if (version === undefined) return undefined;
          await installImport(name, version);

          return undefined;
        });
      },
    };
    return {
      plugin,
      failure: () => importFailure,
      framework:
        dependencies.apps === undefined
          ? Effect.succeed(false)
          : dependencies.apps === host.apps?.version
            ? host.apps.files.pipe(
                Effect.map((files) => {
                  for (const [path, content] of Object.entries(files))
                    filesystem.write(`node_modules/apps/${path}`, content);
                  return true;
                }),
              )
            : install("apps", dependencies.apps, false).pipe(Effect.as(true)),
    };
  }).pipe(
    Effect.catchTag("SchemaError", (cause) =>
      Effect.fail(
        new RuntimeBuildFailed({
          stage: "dependencies",
          location: { file: "package.json" },
          message: boundBuildMessage(`package.json is invalid: ${cause.message}`),
        }),
      ),
    ),
  );
