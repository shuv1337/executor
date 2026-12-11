import { expect } from "@effect/vitest";
import { hostedTestHost, tests } from "@executor-js/lab";
import { HostedApi } from "@executor-js/hosted-server/contracts";
import { Effect, Schema } from "effect";
import declarations from "./package-registry.verifies.ts";

const Failure = Schema.Struct({ _tag: Schema.String, reason: Schema.String });

tests(declarations, {
  "no-package-registry": () =>
    Effect.gen(function* () {
      const host = yield* hostedTestHost;
      const api = yield* host.api(HostedApi);
      const params = { organization: host.organization.id };
      const unsupported = { _tag: "PackageRegistryError", reason: "unsupported" };
      const packages = yield* api.appManagement
        .packages({ params })
        .pipe(Effect.flip, Effect.flatMap(Schema.decodeUnknownEffect(Failure)));
      expect(packages).toEqual(unsupported);
      const publisher = yield* api.appManagement
        .publisher({ params })
        .pipe(Effect.flip, Effect.flatMap(Schema.decodeUnknownEffect(Failure)));
      expect(publisher).toEqual(unsupported);
    }),
});
