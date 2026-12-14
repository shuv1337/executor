import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import {
  ConnectionPolicy,
  connectionRevision,
  routerGrantRevision,
} from "../src/contracts/connection.ts";
import { Grant } from "../src/contracts/grant.ts";
import declarations from "./connection-revision.verifies.ts";

const milliseconds = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_000_000_000_000 }));
const policy = Schema.decodeUnknownSync(ConnectionPolicy)({
  apps: [{ app: "app_notes", runsAs: [{ kind: "app" }], tools: { kind: "readOnly" } }],
});
const revisionAt = (created: number, updated: number, value: ConnectionPolicy) =>
  connectionRevision(new Date(created), new Date(updated), value);
const grantOf = Schema.decodeUnknownSync(Grant);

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
  "router-grant": property({ suffix: Schema.String }, ({ suffix }) =>
    Effect.gen(function* () {
      const id = `grant-${suffix}`;
      const tools = { kind: "tools" as const, approval: "client" as const };
      const grant = grantOf({
        id,
        target: { kind: "mcp", mode: "model" },
        policy: { ...tools, apps: [{ app: "app_notes", tools: { kind: "readOnly" } }] },
      });
      const revision = yield* routerGrantRevision(grant);
      if (grant.policy.kind !== "tools") return yield* Effect.die("A tools policy decoded as all");
      const reordered: Grant = {
        target: { mode: "model", kind: "mcp" },
        policy: {
          apps: grant.policy.apps.map(({ app, tools }) => ({ tools, app })),
          approval: "client",
          kind: "tools",
        },
        id: grant.id,
      };
      expect(yield* routerGrantRevision(reordered)).toBe(revision);
      for (const changed of [
        { ...grant, id: grantOf({ ...grant, id: `${id}-other` }).id },
        { ...grant, policy: { ...grant.policy, approval: "browser" as const } },
        { ...grant, policy: { ...tools, apps: [] } },
        { ...grant, policy: { kind: "all" as const } },
      ])
        expect(yield* routerGrantRevision(changed)).not.toBe(revision);
    }),
  ),
});
