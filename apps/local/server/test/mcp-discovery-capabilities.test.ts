import { expect } from "@effect/vitest";
import { approvalBackend, property, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { localDiscoveryBackend } from "../src/implementation/mcp.ts";
import declarations from "./mcp-discovery-capabilities.verifies.ts";

tests(declarations, {
  capabilities: property({ appsPlatform: Schema.Boolean }, ({ appsPlatform }) =>
    Effect.gen(function* () {
      const request = localDiscoveryBackend(Effect.die("Discovery should be lazy"), appsPlatform);
      const captured = Effect.succeed({
        ...(yield* approvalBackend),
        resolvesCallAccounts: () => Effect.succeed(true),
        hostPicksAccounts: () => Effect.succeed(true),
        hintAppBySlug: () => Effect.succeed(undefined),
      });
      const snapshot = localDiscoveryBackend(captured, appsPlatform);
      const expected = [
        "listApps",
        "listAccounts",
        "listAccountsEach",
        "listTools",
        "searchableTools",
        "searchableKept",
        "searchTools",
        ...(appsPlatform ? ["describeTool", "acceptsUnlistedTools"] : []),
      ].sort();
      for (const discovery of [request, snapshot]) {
        expect(Object.keys(discovery).sort()).toEqual(expected);
        expect(discovery.resolvesCallAccounts).toBeUndefined();
        expect(discovery.hostPicksAccounts).toBeUndefined();
        expect(discovery.hintAppBySlug).toBeUndefined();
        expect(typeof discovery.describeTool).toBe(appsPlatform ? "function" : "undefined");
        expect(typeof discovery.acceptsUnlistedTools).toBe(appsPlatform ? "function" : "undefined");
      }
    }),
  ),
});
