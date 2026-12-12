import { expect } from "@effect/vitest";
import { approvalBackend, property, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { localDiscoveryBackend } from "../src/implementation/mcp.ts";
import declarations from "./mcp-discovery.verifies.ts";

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
      expect(Object.keys(snapshot).sort()).toEqual(Object.keys(request).sort());
      expect(snapshot.resolvesCallAccounts).toBeUndefined();
      expect(snapshot.hostPicksAccounts).toBeUndefined();
      expect(snapshot.hintAppBySlug).toBeUndefined();
      expect(typeof snapshot.describeTool).toBe(appsPlatform ? "function" : "undefined");
      expect(typeof snapshot.acceptsUnlistedTools).toBe(appsPlatform ? "function" : "undefined");
    }),
  ),
});
