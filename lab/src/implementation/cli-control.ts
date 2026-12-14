import { type Cause, Deferred, Effect, Queue, type Scope, Stream } from "effect";
import type { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  type CliControl,
  type CliRunOptions,
  JourneyStepFailed,
  journeyDefaults,
} from "../contracts/journey.ts";
import { scaled, scaledText } from "../contracts/time-scale.ts";

const encoder = new TextEncoder();
const standIn = new URL("./keyring-stand-in.ts", import.meta.url).href;

const failed = (command: string, detail: string) =>
  new JourneyStepFailed({ surface: "cli", step: command, detail });

type Waiting = {
  readonly check: () => boolean;
  readonly done: Deferred.Deferred<void>;
};

const lineReader = (
  command: string,
  stream: Stream.Stream<Uint8Array, unknown>,
  scope: Scope.Scope,
) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    let partial = "";
    let closed = false;
    const eof = yield* Deferred.make<void>();
    let waiting: ReadonlyArray<Waiting> = [];
    const settle = Effect.sync(() => {
      const due = waiting.filter((entry) => closed || entry.check());
      waiting = waiting.filter((entry) => !due.includes(entry));
      for (const entry of due) Deferred.doneUnsafe(entry.done, Effect.void);
    });
    yield* stream.pipe(
      Stream.decodeText,
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          const split = (partial + chunk).split("\n");
          partial = split.pop() ?? "";
          lines.push(...split);
        }).pipe(Effect.andThen(settle)),
      ),
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          closed = true;
        }).pipe(Effect.andThen(settle), Effect.andThen(Deferred.succeed(eof, undefined))),
      ),
      Effect.forkIn(scope),
    );
    const until = <A>(what: string, find: () => A | undefined, orClosed?: () => A) =>
      Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        waiting = [...waiting, { check: () => find() !== undefined, done }];
        yield* settle;
        yield* Deferred.await(done).pipe(
          Effect.timeoutOrElse({
            duration: `${scaled(journeyDefaults.commandWithinSeconds)} seconds`,
            orElse: () =>
              Effect.fail(
                failed(
                  command,
                  `control did not see ${what} within ${scaledText(journeyDefaults.commandWithinSeconds)}`,
                ),
              ),
          }),
        );
        const found = find() ?? orClosed?.();
        if (found === undefined)
          return yield* Effect.fail(failed(command, `the CLI ended before ${what}`));
        return found;
      });
    return { lines, until, closed: () => closed, eof: Deferred.await(eof) };
  });

export const cliControl = (control: NonNullable<CliRunOptions["control"]>) =>
  Effect.gen(function* () {
    const clockIn = yield* Queue.unbounded<string, Cause.Done>();
    const keyringIn = yield* Queue.unbounded<string, Cause.Done>();
    const input = (queue: Queue.Queue<string, Cause.Done>) =>
      Stream.fromQueue(queue).pipe(Stream.map((line) => encoder.encode(`${line}\n`)));
    const additionalFds = {
      fd4: { type: "duplex", stream: input(clockIn) },
      fd5: { type: "duplex", stream: input(keyringIn) },
    } satisfies ChildProcess.CommandOptions["additionalFds"];
    const environment = {
      EXECUTOR_ENVIRONMENT: "e2e",
      EXECUTOR_TEST_CLOCK_FD: "4",
      LAB_KEYRING_FD: "5",
      LAB_KEYRING_MODE: control.keyring,
    };
    const prefix = ["--import", standIn];

    const attach = (
      command: string,
      child: ChildProcessSpawner.ChildProcessHandle,
      scope: Scope.Scope,
    ) =>
      Effect.gen(function* () {
        const clock = yield* lineReader(command, child.getOutputFd(4), scope);
        const keyring = yield* lineReader(command, child.getOutputFd(5), scope);
        const ask = (line: string, answer: string) =>
          Effect.gen(function* () {
            const from = keyring.lines.length;
            yield* Queue.offer(keyringIn, line);
            yield* keyring.until(answer, () =>
              keyring.lines.indexOf(answer, from) === -1 ? undefined : true,
            );
          });
        const pendingLines = () => keyring.lines.filter((line) => line.startsWith("pending "));
        let taken = 0;
        const control = {
          clock: {
            advance: (millis) =>
              Effect.gen(function* () {
                const from = clock.lines.length;
                yield* Queue.offer(clockIn, `advance ${millis}`);
                const woke = (end: number) =>
                  clock.lines
                    .slice(from, end)
                    .flatMap((line) => /^woke (\d+)$/u.exec(line)?.slice(1) ?? [])
                    .map(Number);
                const end = yield* clock.until(
                  `advance ${millis}`,
                  () => {
                    const index = clock.lines.findIndex(
                      (line, at) => at >= from && /^(?:advanced|refused) /u.test(line),
                    );
                    return index === -1 ? undefined : index;
                  },
                  () => (woke(clock.lines.length).length > 0 ? clock.lines.length : undefined),
                );
                if (clock.lines[end]?.startsWith("refused ") === true)
                  return yield* Effect.fail(failed(command, `the CLI refused advance ${millis}`));
                return { woke: woke(end) };
              }),
          },
          keyring: {
            pending: Effect.gen(function* () {
              const index = taken++;
              const line = yield* keyring.until(`a held keyring call`, () => pendingLines()[index]);
              const [, id = "", method = ""] = line.split(" ");
              return { id, method };
            }),
            calls: Effect.sync(() => pendingLines()),
            answered: (count) =>
              keyring.until(`${count} answered keyring calls`, () =>
                keyring.lines.includes(`answered ${count}`) ? true : undefined,
              ),
            hold: ask("hold", "holding"),
            answers: ask("answers", "answering"),
            release: (id) => ask(`release ${id}`, `released ${id}`),
            ended: keyring.until("its end", () =>
              keyring.closed()
                ? { nodeExitRan: keyring.lines.some((line) => line.startsWith("node-exit ")) }
                : undefined,
            ),
          },
        } satisfies CliControl;
        return { control, drained: Effect.all([clock.eof, keyring.eof], { discard: true }) };
      });
    return { additionalFds, environment, prefix, attach };
  });

export type ControlledLaunch = Effect.Success<ReturnType<typeof cliControl>>;

export const uncontrolled = (command: string): CliControl => {
  const refused = Effect.fail(
    failed(command, "this command was started without control: { keyring }"),
  );
  return {
    clock: { advance: () => refused },
    keyring: {
      pending: refused,
      calls: Effect.succeed([]),
      answered: () => refused,
      hold: refused,
      answers: refused,
      release: () => refused,
      ended: refused,
    },
  };
};
