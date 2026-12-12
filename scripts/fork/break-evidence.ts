import assert from "node:assert/strict";
import { basename } from "node:path";

type Expected = { file: string; title: string; assertion: string | number };

export function verifyVitest(json: string, expected: Expected) {
  const report = JSON.parse(json);
  assert.equal(report.success, false);
  assert.equal(report.numFailedTests, 1);
  assert.equal(report.numPassedTests, 0);
  assert.equal(report.testResults.length, 1);
  const [suite] = report.testResults;
  assert.equal(suite.name, expected.file);
  assert.equal(suite.status, "failed");
  assert.equal(suite.message, "", "Suite setup or teardown failed");
  const executed = suite.assertionResults.filter(
    (test: { status: string }) => test.status !== "skipped",
  );
  assert.equal(executed.length, 1, "Expected exactly one executed test");
  const [test] = executed;
  assert.equal(test.title, expected.title);
  assert.equal(test.status, "failed");
  assert.equal(test.failureMessages.length, 1);
  const message: string = test.failureMessages[0];
  assert.match(message, /^AssertionError: /u);
  const { assertion, file } = expected;
  if (typeof assertion === "number") {
    const frame = message
      .split("\n")
      .find((line) => line.trimStart().startsWith("at ") && line.includes(`/${basename(file)}:`));
    assert.ok(
      frame?.includes(`/${basename(file)}:${assertion}:`),
      `Expected ${file}:${assertion}, got ${frame}`,
    );
  } else {
    const first = message.split("\n")[0];
    const prefix = `AssertionError: ${assertion}`;
    assert.ok(
      first === prefix || first?.startsWith(prefix + ": "),
      `Expected ${prefix}, got ${first}`,
    );
  }
}

export function verifyScenario(json: string, target: string, expected: Expected) {
  const report = JSON.parse(json);
  assert.equal(report.outcome, "failed");
  assert.equal(report.entries.length, 1);
  const [entry] = report.entries;
  assert.equal(entry.target, target);
  assert.equal(entry.file, basename(expected.file));
  assert.equal(entry.title, expected.title);
  assert.equal(entry.status, "failed");
}

type GoEvent = { Action: string; Package: string; Test?: string; Output?: string };

export function verifyGo(stdout: string, title: string, assertion: string) {
  const events: GoEvent[] = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const tests = events.filter((event) => event.Test !== undefined);
  assert.deepEqual(
    tests.filter((event) => event.Action !== "output").map((event) => [event.Action, event.Test]),
    [
      ["run", title],
      ["fail", title],
    ],
  );
  assert.equal(events.at(-1)?.Action, "fail");
  assert.equal(events.at(-1)?.Test, undefined);
  assert.ok(
    events.every(
      (event) => event.Package === "executor.sh/self-host" && (!event.Test || event.Test === title),
    ),
  );
  const diagnostics = tests.flatMap(
    (event) =>
      event.Output?.trim()
        .match(/^hardening_test\.go:\d+: (.*)$/u)
        ?.slice(1) ?? [],
  );
  assert.deepEqual(diagnostics, [assertion]);
  assert.doesNotMatch(stdout, /panic:|fatal error:|test timed out/u);
}
