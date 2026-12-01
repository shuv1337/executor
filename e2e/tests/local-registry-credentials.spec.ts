import { randomUUID } from "node:crypto";
import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { withApps } from "../support/apps-release.ts";
import { TestLive, withCase } from "../support/case.ts";
import { credentialedRegistry } from "../support/credentialed-registry.ts";
import { startLocalProduct } from "../support/local-workflow-engines.ts";
import { scenarios } from "../test-plan.ts";

const BuildFailed = Schema.Struct({
  _tag: Schema.Literal("VersionBuildFailed"),
  stage: Schema.String,
  message: Schema.String,
  package: Schema.String,
  version: Schema.optionalKey(Schema.String),
  registry: Schema.String,
  status: Schema.optionalKey(Schema.Int),
});

const missingPackage = "@executor-fixture/missing-package";
const redirectedPackage = "redirected-missing-package";
const longVersion = `1.0.0+${"a".repeat(195)}`;

layer(TestLive, { excludeTestServices: true })("Local registry credentials", (it) => {
  it.effect(
    scenarios.localRegistryCredentials.title,
    (context) =>
      withCase(
        context,
        Effect.gen(function* () {
          const registry = yield* credentialedRegistry(`/${redirectedPackage}`);
          const local = yield* startLocalProduct({ EXECUTOR_NPM_REGISTRY: registry.url });
          for (const { name, version, reportedVersion, status } of [
            { name: missingPackage, version: "1.0.0", reportedVersion: "1.0.0", status: 404 },
            {
              name: "@executor-fixture/_worker",
              version: "1.0.0",
              reportedVersion: "1.0.0",
              status: 404,
            },
            { name: "@executor-fixture/-worker", version: longVersion, status: 404 },
            { name: redirectedPackage, version: "1.0.0", reportedVersion: "1.0.0" },
          ]) {
            const deployed = yield* local.request("POST", "/v1/apps/deploy", {
              owner: "registry-credentials-e2e",
              name: `Registry credentials ${randomUUID().slice(0, 8)}`,
              files: [
                {
                  path: "index.ts",
                  content: `import { defineApp, query, object, router } from "apps";
import missing from "${name}";
export default defineApp({}, { tools: router({
  missing: query({ input: object({}) }, async () => String(missing)),
}) });`,
                },
                {
                  path: "package.json",
                  content: JSON.stringify({
                    type: "module",
                    dependencies: withApps({ [name]: version }),
                  }),
                },
              ],
            });
            expect(deployed.status, deployed.text).toBe(422);
            const failed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BuildFailed))(
              deployed.text,
            );
<<<<<<< HEAD
            for (const secret of registry.secrets)
              expect(deployed.text, "the failure omits the registry's credentials").not.toContain(
                secret,
              );
            // The installer's failure reaches the deployer through the bundler's import resolution.
            expect(failed.stage).toBe("compile");
            expect(failed.package).toBe(name);
            expect(failed.version).toBe(reportedVersion);
            expect(failed.registry).toBe(new URL(registry.url).origin);
            expect(failed.status).toBe(status);
            // The message still names the dependency, registry path and actual HTTP response.
            expect(failed.message).toContain(`Installing ${name}@${version} failed`);
            expect(failed.message).toContain(registry.location);
            expect(failed.message).toContain("HTTP 404");
          }
=======
          expect(failed.stage).toBe("compile");
          expect(failed.message).toContain(`Installing ${missingPackage}@1.0.0 failed`);
          expect(failed.message).toContain(registry.location);
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
        }),
      ),
    120_000,
  );
});
