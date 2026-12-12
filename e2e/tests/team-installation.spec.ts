import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { scenarios } from "../test-plan.ts";
import { createTeamThroughOnboarding } from "../support/actors.ts";
import { Api, body, type Session } from "../support/api.ts";
import { HostedLive, withCase } from "../support/case.ts";
import { Inventory } from "../support/contracts.ts";
import { observeProvisioning } from "../support/evidence.ts";

const Directory = Schema.Struct({ pendingApp: Schema.Boolean });

const installedApp = (manager: Session, organization: string) =>
  Effect.gen(function* () {
    const api = yield* Api;
    const inventory = yield* body(
      Inventory,
      yield* api.request(manager, "GET", `/api/organizations/${organization}/inventory`),
    );
    const apps = inventory.apps.filter((app) => app.slug === "executor" || app.name === "Executor");
    expect(apps).toEqual([expect.objectContaining({ slug: "executor", name: "Executor" })]);
    const app = apps[0]!;
    expect(inventory.links.filter((link) => link.app === app.id)).toHaveLength(1);
    return app.id;
  });

layer(HostedLive, { excludeTestServices: true })("Team installation", (it) => {
  it.effect(scenarios.teamInstallationFromRequest.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api;
        const observation = yield* observeProvisioning;
        const { owner, organization, traceId } = yield* createTeamThroughOnboarding();
        const directory = yield* body(
          Directory,
          yield* api.request(owner, "GET", `/api/organizations/${organization.id}/resources`),
        );
        expect(directory.pendingApp).toBe(false);
        yield* installedApp(owner, organization.id);
        const request = yield* observation.team(organization.id, "request");
        expect(request.traceId).toBe(traceId);
      }),
    ),
  );

  it.effect(scenarios.teamInstallationConcurrent.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const observation = yield* observeProvisioning;
        const { owner, organization, traceId, invite } = yield* createTeamThroughOnboarding();
        const request = yield* observation.team(organization.id, "request");
        const background = yield* observation.team(organization.id, "background");
        expect(request.traceId).toBe(traceId);
        expect(request.claimed || background.claimed).toBe(true);
        const admin = yield* invite("admin");
        yield* observation.members(organization.id);
        const app = yield* installedApp(owner, organization.id);
        expect(yield* installedApp(admin, organization.id)).toBe(app);
      }),
    ),
  );
});
