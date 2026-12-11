import { Buffer } from "node:buffer";
import { Effect, FileSystem, Option, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class PatchedCopyFailed extends Schema.TaggedError<PatchedCopyFailed>()(
  "PatchedCopyFailed",
  { step: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `Building the patched copy failed at ${this.step}:\n${this.detail}`;
  }
}

export type CommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
};

export const runCommand = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly extendEnv?: boolean;
    readonly input?: Uint8Array;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          cwd: options.cwd,
          extendEnv: options.extendEnv ?? true,
          env: { ...options.env },
          stdin: options.input === undefined ? "ignore" : Stream.make(options.input),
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
      return {
        exitCode: Number(exitCode),
        stdout,
        stderr,
        output: stdout + stderr,
      } satisfies CommandResult;
    }),
  );

const must = (step: string, result: CommandResult) =>
  result.exitCode === 0
    ? Effect.succeed(result)
    : Effect.fail(new PatchedCopyFailed({ step, detail: result.output.trimEnd() }));

export const scratchGit = (
  cwd: string,
  step: string,
  args: ReadonlyArray<string>,
  input?: Uint8Array,
) =>
  runCommand("git", args, {
    cwd,
    extendEnv: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    ...(input === undefined ? {} : { input }),
  }).pipe(Effect.flatMap((result) => must(step, result)));

export const patchedFiles = (patch: string): ReadonlyArray<string> => [
  ...new Set(
    patch.split("\n").flatMap((line) => {
      const match = /^(?:\+\+\+|---) (?:[ab]\/)?(\S+)/u.exec(line);
      return match === null || match[1] === undefined || match[1] === "/dev/null" ? [] : [match[1]];
    }),
  ),
];

export const patchApplies = (root: string, patchFile: string) =>
  runCommand("git", ["apply", "--check", patchFile], { cwd: root }).pipe(
    Effect.map((result) => result.exitCode === 0),
  );

export const inCopy = (
  directory: string,
  step: string,
  command: string,
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string>>,
) =>
  runCommand(command, args, { cwd: directory, ...(env === undefined ? {} : { env }) }).pipe(
    Effect.flatMap((result) => must(step, result)),
  );

const fileState = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(file).pipe(
    Effect.catchIf(
      (error) =>
        error.reason._tag === "NotFound" ||
        (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR",
      () => Effect.succeed(undefined),
    ),
  );
  if (info === undefined) return undefined;
  if (info.type === "SymbolicLink") return `link:${yield* fs.readLink(file)}`;
  if (info.type !== "File") return info.type;
  const contents = yield* fs.readFile(file);
  return `${info.mode}:${Buffer.from(contents).toString("base64")}`;
});

export const applyCopyPatch = Effect.fnUntraced(function* (options: {
  readonly directory: string;
  readonly patch: Uint8Array;
  readonly label: string;
  readonly reverse?: boolean;
}) {
  const path = yield* Path.Path;
  const step = `applying ${options.label}`;
  // external: Git apply accepts a non-repository git-dir and does not discover another one.
  const args = ["--git-dir=/dev/null", "apply", "--whitespace=nowarn"];
  const apply = (flags: ReadonlyArray<string>, reverse = options.reverse, input = options.patch) =>
    scratchGit(
      options.directory,
      step,
      [...args, ...(reverse ? ["--reverse"] : []), ...flags, "-"],
      input,
    );
  const names = (stdout: string) =>
    stdout.split("\0").flatMap((record) => {
      const name = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]+)$/u.exec(record)?.[1];
      return name === undefined ? [] : [name];
    });
  const checked = yield* apply(["--check", "--numstat", "-z"]);
  const affected = new Set(names(checked.stdout));
  // external: Git numstat only emits the destination, so query the other direction for renames.
  const renames = Buffer.from(options.patch)
    .toString("latin1")
    .split(/^(?=diff --git )/mu)
    .filter((entry) => entry.startsWith("diff --git ") && /^rename from /mu.test(entry));
  if (renames.length > 0) {
    const sources = yield* apply(
      ["--numstat", "-z"],
      !options.reverse,
      Buffer.from(renames.join(""), "latin1"),
    );
    for (const name of names(sources.stdout)) affected.add(name);
  }
  if (affected.size === 0)
    return yield* new PatchedCopyFailed({
      step,
      detail: "Git found no paths to patch in the copy.",
    });
  const readState = (name: string) => fileState(path.join(options.directory, name));
  const before = yield* Effect.forEach(affected, (name) =>
    Effect.map(readState(name), (state) => ({ name, state })),
  );
  yield* apply([]);
  for (const { name, state } of before)
    if (state === (yield* readState(name)))
      return yield* new PatchedCopyFailed({
        step,
        detail: `The patch did not change ${name} in the copy.`,
      });
});

export const downloadedByInstallScripts = ["node_modules/dugite/git"] as const;

export const offlineInstallScripts = ["@embedded-postgres/"] as const;

const PostInstall = Schema.Struct({
  name: Schema.String,
  scripts: Schema.optional(Schema.Struct({ postinstall: Schema.optional(Schema.String) })),
});

const installedPackages = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const modules = path.join(directory, "node_modules");
    const candidates: Array<string> = [];
    const scoped = (parent: string) =>
      Effect.gen(function* () {
        for (const entry of yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => [])))
          if (entry.startsWith("@"))
            for (const name of yield* fs
              .readDirectory(path.join(parent, entry))
              .pipe(Effect.orElseSucceed(() => [])))
              candidates.push(path.join(parent, entry, name));
      });
    yield* scoped(modules);
    for (const store of yield* fs
      .readDirectory(path.join(modules, ".bun"))
      .pipe(Effect.orElseSucceed(() => [])))
      yield* scoped(path.join(modules, ".bun", store, "node_modules"));
    const found = new Map<string, string>();
    for (const candidate of candidates) {
      const manifest = yield* fs
        .readFileString(path.join(candidate, "package.json"))
        .pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PostInstall))),
          Effect.option,
        );
      if (Option.isNone(manifest)) continue;
      const script = manifest.value.scripts?.postinstall;
      if (
        script !== undefined &&
        offlineInstallScripts.some((prefix) => manifest.value.name.startsWith(prefix))
      )
        found.set(yield* fs.realPath(candidate), script);
    }
    return found;
  });

export const offlineInstall = (options: { readonly root: string; readonly directory: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* inCopy(options.directory, "bun install", "bun", [
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
    ]);
    yield* Effect.forEach(
      downloadedByInstallScripts,
      (relative) =>
        Effect.gen(function* () {
          const source = path.join(options.root, relative);
          if (!(yield* fs.exists(source))) return;
          const target = path.join(
            yield* fs.realPath(path.join(options.directory, path.dirname(relative))),
            path.basename(relative),
          );
          yield* fs.remove(target, { recursive: true, force: true });
          yield* inCopy(options.directory, `copying ${relative} from the checkout`, "cp", [
            "-a",
            yield* fs.realPath(source),
            target,
          ]);
        }),
      { discard: true },
    );
    for (const [directory, script] of yield* installedPackages(options.directory))
      yield* inCopy(directory, `running ${path.basename(directory)}'s install script`, "sh", [
        "-c",
        script,
      ]);
  });

export const patchedCopy = (options: {
  readonly root: string;
  readonly patchFile: string;
  readonly label: string;
  readonly scratchRoot: string;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: options.scratchRoot,
      prefix: `break-${options.label}-`,
    });
    const listed = yield* runCommand("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: options.root,
      env: {
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_OBJECT_DIRECTORY: undefined,
      },
    }).pipe(Effect.flatMap((result) => must("listing the checkout's files", result)));
    const files = listed.stdout.split("\0").filter((file) => file !== "");
    yield* Effect.forEach(
      files,
      (file) =>
        Effect.gen(function* () {
          const source = path.join(options.root, file);
          if (!(yield* fs.exists(source))) return;
          const target = path.join(directory, file);
          yield* fs.makeDirectory(path.dirname(target), { recursive: true });
          const info = yield* fs.lstat(source);
          if (info.type === "SymbolicLink") yield* fs.symlink(yield* fs.readLink(source), target);
          else yield* fs.copyFile(source, target);
        }),
      { concurrency: 32, discard: true },
    );
    yield* applyCopyPatch({
      directory,
      patch: yield* fs.readFile(options.patchFile),
      label: options.patchFile,
    });
    yield* offlineInstall({ root: options.root, directory });
    return { directory, files: files.length };
  });
