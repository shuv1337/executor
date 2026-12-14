import "./implementation/e2e-process.ts";
import { fstatSync, writeSync } from "node:fs";
import net from "node:net";
import { Clock, Context, Duration, Effect, Exit, Layer } from "effect";
import { TestClock } from "effect/testing";
import { runCli } from "./implementation/run-cli.ts";

const fd = 4;
const maxAdvanceMs = 86_400_000;
const requested = process.env.EXECUTOR_TEST_CLOCK_FD;
delete process.env.EXECUTOR_TEST_CLOCK_FD;
const open = () => {
  try {
    fstatSync(fd);
    return true;
  } catch {
    return false;
  }
};
if (process.env.EXECUTOR_ENVIRONMENT !== "e2e" || requested !== String(fd) || !open()) {
  process.stderr.write(
    "The controlled CLI runs only with EXECUTOR_ENVIRONMENT=e2e and EXECUTOR_TEST_CLOCK_FD=4 open.\n",
  );
  process.exit(2);
}

const parentGone = (error: unknown) =>
  error instanceof Error && "code" in error && (error.code === "EPIPE" || error.code === "EBADF");
const send = (line: string) => {
  try {
    writeSync(fd, `${line}\n`);
  } catch (error) {
    if (!parentGone(error)) throw error;
  }
};

const controlledClock = Layer.effectContext(
  Effect.gen(function* () {
    const context = yield* Layer.build(TestClock.layer({ warningDelay: Duration.infinity }));
    const test = yield* TestClock.testClockWith(Effect.succeed).pipe(
      Effect.provideContext(context),
    );
    yield* test.setTime(yield* Clock.currentTimeMillis);
    const clock: Clock.Clock = {
      ...test,
      sleep: (duration) =>
        test
          .sleep(duration)
          .pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) && Duration.toMillis(duration) > 0
                ? Effect.sync(() => send(`woke ${Duration.toMillis(duration)}`))
                : Effect.void,
            ),
          ),
    };
    let elapsed = 0;
    let advancing = Promise.resolve();
    let partial = "";
    const control = new net.Socket({ fd, readable: true, writable: true });
    control.setEncoding("utf8");
    control.on("data", (chunk: string) => {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        const millis = Number(/^advance (\d+)$/u.exec(line)?.[1]);
        if (!Number.isSafeInteger(millis) || millis < 1 || millis > maxAdvanceMs) {
          send(`refused ${line}`);
          continue;
        }
        advancing = advancing
          .then(() => Effect.runPromise(test.adjust(millis)))
          .then(() => send(`advanced ${(elapsed += millis)}`))
          .catch(() => send(`refused ${line}`));
      }
    });
    control.on("error", () => {});
    control.unref();
    return Context.add(context, Clock.Clock, clock);
  }),
);

runCli({ services: controlledClock });
