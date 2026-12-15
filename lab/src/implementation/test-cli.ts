import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Redacted } from "effect";
import { Hex } from "effect/encoding";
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
    const cli = yield* openCli({
      checkout: repositoryRoot,
      directory,
      host: options.host,
      apiKey: options.apiKey,
      normaliser: makeNormaliser({
        t0: options.t0 ?? currentSession()?.t0,
        paths: { [directory]: "<cli>" },
      }),
    });
    const saveToolsSession = (
      host: string,
      accessToken: Redacted.Redacted<string>,
      options?: { readonly expiresAt: number },
    ) =>
      Effect.gen(function* () {
        const key = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new TextEncoder().encode(`Executor Tools\n${host}`)),
        );
        const auth = `${directory}/home/.local/state/executor/auth`;
        yield* fs.makeDirectory(auth, { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(
          `${auth}/${Hex.encode(new Uint8Array(key))}.json`,
          JSON.stringify({
            clientId: "lab-cli",
            accessToken: Redacted.value(accessToken),
            refreshToken: "lab-refresh-token",
            expiresAt: options?.expiresAt ?? Number.MAX_SAFE_INTEGER,
            resource: `${host}/mcp`,
          }),
          { mode: 0o600 },
        );
      });
    return { ...cli, saveToolsSession };
  }).pipe(Effect.provide(NodeServices.layer));
