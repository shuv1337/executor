import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class PackFailed extends Schema.TaggedError<PackFailed>()("PackFailed", {
  message: Schema.String,
}) {}

const decodePacked = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.Struct({ filename: Schema.String }))),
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
            child.stdout.pipe(Stream.decodeText(), Stream.mkString),
            child.stderr.pipe(Stream.decodeText(), Stream.mkString),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        const failure = (reason: string) =>
          new PackFailed({
            message:
              `npm pack --json for ${staged} ${reason}\n` +
              `stderr: ${stderr.trim() || "(empty)"}\n` +
              `stdout preview: ${stdout.trim().slice(0, 500) || "(empty)"}`,
          });
        if (code !== 0)
          return yield* failure(
            `exited with code ${code}. Check the staged directory and npm output below.`,
          );
        const packed = yield* decodePacked(stdout).pipe(
          Effect.mapError(() =>
            failure(
              "returned unexpected output. Expected a non-empty JSON array with a string filename for each archive. Check npm --version and remove any extra output on stdout.",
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
