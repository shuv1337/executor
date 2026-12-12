import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { drainOutput } from "../e2e/bounded-output.ts";

const packOutputLimit = 4 * 1024 * 1024;
const stderrLimit = 4096;

class PackFailed extends Schema.TaggedError<PackFailed>()("PackFailed", {
  message: Schema.String,
}) {}

const decodePacked = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.Struct({ filename: Schema.NonEmptyString }))),
);

NodeRuntime.runMain(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = yield* fs.makeTempDirectoryScoped();
    const npm =
      process.platform === "win32"
        ? {
            command: process.execPath,
            prefix: [path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")],
          }
        : { command: "npm", prefix: [] };
    const pack = (staged: string, archive: string) =>
      Effect.gen(function* () {
        const child = yield* processes.spawn(
          ChildProcess.make(npm.command, [
            ...npm.prefix,
            "pack",
            staged,
            "--json",
            "--ignore-scripts",
            "--pack-destination",
            directory,
          ]),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [
            drainOutput(child.stdout, packOutputLimit),
            drainOutput(child.stderr, stderrLimit),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        const failure = (reason: string) =>
          new PackFailed({
            message:
              `npm pack --json for ${staged} exited with code ${code}. ${reason}\n` +
              `stderr: ${stderr.text.trim() || "(empty)"}${stderr.truncated ? " [truncated]" : ""}\n` +
              `stdout preview: ${stdout.text.slice(0, 500).trim() || "(empty)"}`,
          });
        if (stdout.truncated)
          return yield* failure(
            `stdout exceeded ${packOutputLimit} characters. Check the package contents and npm output.`,
          );
        if (code !== 0) return yield* failure("Check the staged directory and npm output below.");
        const packed = yield* decodePacked(stdout.text).pipe(
          Effect.mapError(() =>
            failure(
              "Expected a non-empty JSON array with a non-empty string filename for each archive. Check npm --version and remove any extra output on stdout.",
            ),
          ),
        );
        yield* fs.copyFile(path.join(directory, packed[0].filename), archive);
      });
    yield* fs.makeDirectory(".local/test-runtime", { recursive: true });
    yield* pack("packages/apps/dist", ".local/test-runtime/apps.tgz");
    const staged = yield* processes.exitCode(
      ChildProcess.make(process.execPath, ["packages/apps-next/scripts/stage.mjs"], {
        env: { APPS_NEXT_FORK_VERSION: "" },
        extendEnv: true,
        stdout: "inherit",
        stderr: "inherit",
      }),
    );
    if (staged !== 0)
      return yield* Effect.die(new Error(`Staging apps 2 failed with exit code ${staged}.`));
    yield* pack("packages/apps-next/dist", ".local/test-runtime/apps-next.tgz");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
