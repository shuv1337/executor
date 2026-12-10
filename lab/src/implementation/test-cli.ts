import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, type Redacted } from "effect";
import { repositoryRoot } from "./call-site.ts";
import { openCli } from "./cli.ts";
import { makeNormaliser } from "./normalise.ts";

export const openTestCli = (options: {
  readonly host?: string;
  readonly apiKey?: Redacted.Redacted<string>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "executor-test-cli-" });
    return yield* openCli({
      checkout: repositoryRoot,
      directory,
      host: options.host,
      apiKey: options.apiKey,
      normaliser: makeNormaliser({ t0: undefined, paths: { [directory]: "<cli>" } }),
    });
  }).pipe(Effect.provide(NodeServices.layer));
