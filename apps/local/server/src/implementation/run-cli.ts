import {
  appFailureExitCode,
  credentialStoreCallRunning,
  describeAppFailure,
  encodeAppFailure,
  loadModule,
  renderAppFailure,
} from "@executor-js/app-management/cli";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Console, Effect, Layer, Runtime } from "effect";
import { CliError, Command } from "effect/cli";
import { cli, entry, explained } from "./cli.ts";
import { processOutput } from "./process-output.ts";

export const runCli = (options?: { readonly services?: Layer.Layer<never> }) =>
  NodeRuntime.runMain(
    Command.run(cli, { version: process.env.EXECUTOR_BUILD_VERSION ?? "0.0.0-dev" }).pipe(
      Effect.scoped,
      Effect.raceFirst(processOutput.closed),
      Effect.catch((error) => {
        if (CliError.isCliError(error)) return Effect.fail(error);
        return Effect.gen(function* () {
          const described = explained(error) ? undefined : yield* describeAppFailure(error);
          const update =
            described === undefined
              ? undefined
              : yield* loadModule("the update check", () => import("./update-notice.ts")).pipe(
                  Effect.flatMap(({ outdatedCli }) => outdatedCli(entry)),
                  Effect.orElseSucceed(() => undefined),
                );
          const failure =
            described === undefined || update === undefined ? described : { ...described, update };
          yield* Console.error(
            explained(error)
              ? error.message
              : failure === undefined
                ? "Executor could not start. Check the configured keys and whether the port is already in use."
                : renderAppFailure(failure),
          );
          if (failure !== undefined && !process.stdout.isTTY)
            yield* Console.log(encodeAppFailure(failure));
          yield* Effect.sync(() => {
            process.exitCode = failure === undefined ? 1 : appFailureExitCode(failure);
          });
        });
      }),
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
          ? Effect.void
          : Effect.logError(cause),
      ),
      Effect.provideService(Console.Console, processOutput.console),
      Effect.provide(
        options?.services === undefined
          ? NodeServices.layer
          : Layer.merge(NodeServices.layer, options.services),
      ),
    ),
    {
      disableErrorReporting: true,
      teardown: (exit, onExit) =>
        processOutput.teardown(exit, (code) => {
          // external: Node's exit joins libuv's worker threads, and one still waits on the keyring,
          // so even process.exit would hang. execve ends those threads and keeps the exit code.
          if (process.platform === "linux" && credentialStoreCallRunning())
            try {
              process.execve?.("/bin/sh", [
                "sh",
                "-c",
                'exit "$1"',
                "sh",
                String(code === 0 ? Number(process.exitCode ?? 0) : code),
              ]);
            } catch {}
          onExit(code);
        }),
    },
  );
