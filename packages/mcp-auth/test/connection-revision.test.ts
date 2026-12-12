import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { ConnectionPolicy, connectionRevision } from "../src/contracts/connection.ts";
import declarations from "./connection-revision.verifies.ts";

const milliseconds = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_000_000_000_000 }));
const policy = Schema.decodeUnknownSync(ConnectionPolicy)({
  apps: [{ app: "app_notes", runsAs: [{ kind: "app" }], tools: { kind: "readOnly" } }],
});
const revisionAt = (created: number, updated: number, value: ConnectionPolicy) =>
  connectionRevision(new Date(created), new Date(updated), value);

tests(declarations, {
  "canonical-policy": property(
    { start: milliseconds, elapsed: milliseconds },
    ({ start, elapsed }) =>
      Effect.gen(function* () {
        const updated = start + elapsed + 1;
        const revision = yield* revisionAt(start, updated, policy);
        const reordered = {
          apps: policy.apps.map(({ app, runsAs, tools }) => ({ tools, runsAs, app })),
        };
        expect(yield* revisionAt(start, updated, reordered)).toBe(revision);
        expect(yield* revisionAt(start + 1, updated, policy)).not.toBe(revision);
        expect(yield* revisionAt(start, updated + 1, policy)).not.toBe(revision);
        expect(yield* revisionAt(start, updated, { apps: [] })).not.toBe(revision);
      }),
  ),
});
