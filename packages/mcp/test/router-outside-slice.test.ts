import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import {
  dispatchable,
  exposes,
  resolveRouter,
  type SurfaceApp,
} from "../src/implementation/tool-surface.ts";
import declarations from "./router-outside-slice.verifies.ts";

const app = (slug: string): SurfaceApp => ({
  id: `app_${slug}` as never,
  slug: slug as never,
  name: slug,
  router: slug,
});

tests(declarations, {
  "dispatchable-past-routed-slice": property({ routed: Schema.Literal(1) }, ({ routed }) =>
    Effect.sync(() => {
      const apps = [app("alpha"), app("beta")];
      const beta = resolveRouter(apps, "beta");
      expect(beta).toBeDefined();
      if (beta === undefined) return;
      const routers = { kind: "routers" as const, routed };
      expect(exposes(routers, beta)).toBe(false);
      expect(dispatchable(routers, beta)).toBe(beta);
      expect(dispatchable({ kind: "legacy" }, beta)).toBeUndefined();
      expect(dispatchable({ kind: "direct" }, beta)).toBeUndefined();
      const direct = {
        kind: "direct" as const,
        name: "alpha_read",
        app: apps[0] as SurfaceApp,
        tool: "read",
        count: 2,
      };
      expect(dispatchable({ kind: "direct" }, direct)).toBe(direct);
      expect(dispatchable({ kind: "routers", routed: 2 }, direct)).toBeUndefined();
      expect(dispatchable(routers, resolveRouter(apps, "missing"))).toBeUndefined();
    }),
  ),
});
