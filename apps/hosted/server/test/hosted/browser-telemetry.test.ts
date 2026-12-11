import { expect } from "@effect/vitest";
import { hostedTestHost, tests } from "@executor-js/lab";
import { Effect } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./browser-telemetry.verifies.ts";

tests(declarations, {
  "requires-session": () =>
    Effect.gen(function* () {
      const host = yield* hostedTestHost;
      const anonymous = yield* host.http({ credential: "none" });
      const dashboard = yield* host.http();
      const foreign = yield* host.http({ origin: "https://elsewhere.example" });
      for (const signal of ["traces", "logs"]) {
        const request = HttpClientRequest.post(`/api/telemetry/${signal}`).pipe(
          HttpClientRequest.bodyJsonUnsafe(
            signal === "traces" ? { resourceSpans: [] } : { resourceLogs: [] },
          ),
        );
        expect((yield* anonymous.execute(request)).status).toBe(401);
        expect((yield* foreign.execute(request)).status).toBe(403);
        expect((yield* dashboard.execute(request)).status).toBe(202);
      }
    }),
});
