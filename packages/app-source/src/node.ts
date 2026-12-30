import * as NodeServices from "@effect/platform-node/NodeServices";
import { join } from "node:path";
import { Config, Effect, Exit, FileSystem, Path, Schema, Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as PlatformError from "effect/PlatformError";
import { SourceError, type RepositoryBackend } from "@executor-js/sdk/core";
import { gitRepositories } from "./implementation/git-repositories.ts";
import { uploadPackBody } from "./implementation/protected-git.ts";

export interface NativeGit {
  readonly executable: string;
  readonly environment: Readonly<Record<string, string>>;
}

export const systemGit: NativeGit = { executable: "git", environment: {} };

export const bundledGit = (directory: string): NativeGit =>
  process.platform === "win32"
    ? {
        executable: join(directory, "cmd", "git.exe"),
        environment: { GIT_EXEC_PATH: join(directory, "mingw64", "libexec", "git-core") },
      }
    : {
        executable: join(directory, "bin", "git"),
        environment: {
          GIT_EXEC_PATH: join(directory, "libexec", "git-core"),
          GIT_TEMPLATE_DIR: join(directory, "share", "git-core", "templates"),
          ...(process.platform === "linux" ? { PREFIX: directory } : {}),
        },
      };

const run = (
  git: NativeGit,
  args: ReadonlyArray<string>,
  input?: Uint8Array,
  environment?: Record<string, string>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const process = yield* spawner.spawn(
        ChildProcess.make(git.executable, [...safeConfig, ...args], {
          stdin: input === undefined ? "ignore" : Stream.succeed(input),
          stdout: "pipe",
          stderr: "ignore",
          extendEnv: false,
          env: processEnvironment(git, environment),
        }),
      );
      const chunks: Uint8Array[] = [];
      let length = 0;
      yield* process.stdout.pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            chunks.push(chunk);
            length += chunk.length;
          }),
        ),
      );
      const output = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
      }
      return { code: Number(yield* process.exitCode), output };
    }),
  ).pipe(Effect.mapError(() => new SourceError({ reason: "git" })));

// external: Git reads configuration, helpers and hooks from -c and GIT_* variables.
const safeConfig = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "core.longpaths=true",
];

const processEnvironment = (git: NativeGit, environment: Record<string, string> | undefined) => {
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(globalThis.process.env))
    if (value !== undefined && !name.toUpperCase().startsWith("GIT_")) inherited[name] = value;
  return {
    ...inherited,
    ...git.environment,
    ...environment,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
};

// external: Git counts only the pack in receive.maxInputSize; the HTTP body also includes the commands.
export const gitPushBytes = Config.schema(
  Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 4 * 1024 ** 2 }),
  ),
  "EXECUTOR_GIT_MAX_PUSH_BYTES",
).pipe(Config.withDefault(1024 ** 3));

const httpBackend = (
  git: NativeGit,
  maximum: number,
  environment: Record<string, string>,
  body: ReadableStream<Uint8Array> | null,
) =>
  Effect.gen(function* () {
    const upload = environment.PATH_INFO?.endsWith("/git-upload-pack");
    const env = { ...environment };
    let remaining = maximum + 4 * 1024 ** 2;
    let input = body;
    if (upload) {
      const bytes = yield* uploadPackBody(body, env.HTTP_CONTENT_ENCODING ?? null);
      delete env.HTTP_CONTENT_ENCODING;
      env.CONTENT_LENGTH = String(bytes.byteLength);
      input = new Response(bytes).body;
      remaining = bytes.byteLength;
    } else if (env.HTTP_CONTENT_ENCODING !== undefined)
      return yield* new SourceError({ reason: "protected" });
    const bounded = input?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (chunk.length > remaining) {
            controller.enqueue(chunk.subarray(0, remaining));
            controller.terminate();
            return;
          }
          remaining -= chunk.length;
          controller.enqueue(chunk);
        },
      }),
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Scope.make();
    const process = yield* spawner
      .spawn(
        ChildProcess.make(
          git.executable,
          [...safeConfig, "-c", `receive.maxInputSize=${maximum}`, "http-backend"],
          {
            stdin:
              bounded === undefined
                ? "ignore"
                : Stream.fromReadableStream({
                    evaluate: () => bounded,
                    onError: (cause) =>
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "Stream",
                        method: "read",
                        description: "The Git request body failed",
                        cause,
                      }),
                  }),
            stdout: "pipe",
            stderr: "ignore",
            extendEnv: false,
            env: processEnvironment(git, env),
          },
        ),
      )
      .pipe(
        Scope.provide(scope),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      );
    return yield* Stream.toReadableStreamEffect(
      process.stdout.pipe(Stream.onExit((exit) => Scope.close(scope, exit))),
    );
  }).pipe(
    Effect.mapError((error) =>
      error instanceof SourceError ? error : new SourceError({ reason: "git" }),
    ),
  );

export const nativeRepositories = (
  directory: string,
  git: NativeGit,
  newFormat: boolean,
  maximum: number,
): RepositoryBackend => {
  const provide = Effect.provide(NodeServices.layer);
  return gitRepositories({
    directory,
    newFormat,
    git: (args, input, environment) => run(git, args, input, environment).pipe(provide),
    httpBackend: (environment, body) => httpBackend(git, maximum, environment, body).pipe(provide),
    createDirectory: (path) =>
      FileSystem.FileSystem.use((fs) =>
        fs.makeDirectory(path, { recursive: true, mode: 0o700 }),
      ).pipe(
        Effect.mapError(() => new SourceError({ reason: "git" })),
        provide,
      ),
    temporaryIndex: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "executor-git-" }), "index");
    }).pipe(
      Effect.mapError(() => new SourceError({ reason: "git" })),
      provide,
    ),
  });
};
