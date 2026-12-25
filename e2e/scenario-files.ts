import { Effect, Path, Schema } from "effect";
import type { Target } from "./report-model.ts";
import { exactly } from "./scenario-parts.ts";
import { scenariosForSuite, type CloudMode } from "./test-plan.ts";

class FileSelectionFailed extends Schema.TaggedError<FileSelectionFailed>()("FileSelectionFailed", {
  message: Schema.String,
}) {}

export const filePattern = Effect.fn("filePattern")(function* (options: {
  readonly files: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<typeof Target.Type>;
  readonly suite: "all" | "hosted";
  readonly cloudMode: CloudMode;
  readonly name: string;
}) {
  const path = yield* Path.Path;
  const plan = scenariosForSuite("all", options.cloudMode);
  const inSuite = new Set(
    scenariosForSuite(options.suite, options.cloudMode).map((scenario) => scenario.title),
  );
  const named = yield* Effect.try({
    try: () => new RegExp(options.name),
    catch: () =>
      new FileSelectionFailed({
        message: "The test-name filter is not a valid regular expression.",
      }),
  });
  const titles = new Set<string>();
  for (const given of options.files) {
    const own = plan.filter(
      ({ file }) => file === given || path.resolve("e2e/tests", file) === path.resolve(given),
    );
    if (own.length === 0)
      return yield* new FileSelectionFailed({
        message: `--file ${given} names no spec file in e2e/test-plan.ts. Give its name or path from the repository root, such as e2e/tests/cloud-rollback.spec.ts. A tooling suite has no scenarios there: run its own bun run e2e:<name> script from package.json.`,
      });
    const file = own[0]!.file;
    for (const target of options.targets) {
      const scheduled = own.filter(
        (scenario) =>
          inSuite.has(scenario.title) && scenario.targets[target].status === "scheduled",
      );
      if (scheduled.length === 0) {
        const reasons = new Set(
          own.flatMap((scenario) => {
            const at = scenario.targets[target];
            return at.status === "scheduled" ? [] : [at.reason];
          }),
        );
        return yield* new FileSelectionFailed({
          message: `--file ${given}: ${file} has no scenario scheduled on ${target} in this run. ${
            reasons.size === 0
              ? "This target runs only scenarios scheduled on both self-host and cloud."
              : `The plan says: ${[...reasons].join(" ")}`
          }`,
        });
      }
      const matching = scheduled.filter((scenario) => named.test(scenario.title));
      if (matching.length === 0)
        return yield* new FileSelectionFailed({
          message: `--file ${given}: --test-name ${JSON.stringify(options.name)} matches none of the scenarios ${file} runs on ${target}. Leave it out to run them all, or match one of:\n${scheduled.map((scenario) => `- ${scenario.title}`).join("\n")}`,
        });
      for (const scenario of matching) titles.add(scenario.title);
    }
  }
  return { pattern: exactly([...titles]), count: titles.size };
});
