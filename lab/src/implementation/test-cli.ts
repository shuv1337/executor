import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, type Redacted } from "effect";
import { repositoryRoot } from "./call-site.ts";
import { openCli } from "./cli.ts";
import { makeNormaliser } from "./normalise.ts";
import { currentSession } from "./session.ts";

export const openTestCli = (options: {
  readonly host?: string;
  readonly apiKey?: Redacted.Redacted<string>;
  readonly directory?: string;
  readonly t0?: number;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory =
      options.directory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "executor-test-cli-" }));
    return yield* openCli({
      checkout: repositoryRoot,
      directory,
      host: options.host,
      apiKey: options.apiKey,
      normaliser: makeNormaliser({
        t0: options.t0 ?? currentSession()?.t0,
        paths: { [directory]: "<cli>" },
      }),
    });
  }).pipe(Effect.provide(NodeServices.layer));
