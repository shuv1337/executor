import { randomBytes } from "node:crypto";
import { setupToken } from "./setup-token.ts";
import { Clock, Effect, Context, Layer, Schedule, Schema } from "effect";
import { secret } from "./failure-text.ts";
import { Api, RequestFailed, SessionClients, body, type Session } from "./api.ts";
import { Target } from "./platform.ts";
import { Organization, Resource } from "./contracts.ts";
import {
  FixtureActors,
  FixtureActor,
  FixtureFailed,
  FixtureUser,
  fixtureRequest,
} from "../sdk/fixtures.ts";

export const password = "Synthetic-e2e-password-2026";
export class Actors extends Context.Service<
  Actors,
  {
    readonly owner: Session;
    readonly admin: Session;
    readonly member: Session;
    readonly organization: typeof Organization.Type;
  }
>()("e2e/Actors") {
  static readonly layer = Layer.effect(
    Actors,
    Effect.gen(function* () {
      const target = yield* Target;
      return target.metadata.target === "cloud"
        ? yield* createCloudScenarioActors
        : yield* provisionSelfHostActors;
    }),
  );
}
export const freshOwnerSession = Effect.gen(function* () {
  const target = yield* Target;
  const clients = yield* SessionClients;
  const session = yield* clients.session();
  if (target.metadata.target === "cloud") {
    const actors = yield* Actors;
    if (target.fixtures === undefined || target.scenarioId === undefined)
      return yield* new FixtureFailed({
        operation: "Cloud scenario requires its fixture capability",
      });
    const value = yield* fixtureRequest(target.fixtures, "/session", {
      id: target.scenarioId,
      role: "owner",
    }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(FixtureActor)));
    const renewed = yield* clients.session(secret(value.cookies));
    yield* ready(
      (yield* clients.request(
        renewed,
        "GET",
        `/api/organizations/${actors.organization.id}/access`,
      )).status,
    );
    return renewed;
  }
  const response = yield* clients.request(session, "POST", "/api/auth/sign-in/email", {
    email: "owner@example.test",
    password,
  });
  yield* ready(response.status);
  return session;
});
export const provisionSelfHostActors = Effect.gen(function* () {
  const api = yield* SessionClients;
  const owner = yield* api.session();
  const configuration = yield* api.request(owner, "GET", "/api/auth/self-host/config");
  yield* ready(configuration.status);
  const { setup: fresh } = yield* body(Schema.Struct({ setup: Schema.Boolean }), configuration);
  const setup = yield* api.request(
    owner,
    "POST",
    fresh ? "/api/auth/self-host/setup" : "/api/auth/sign-in/email",
    {
      name: "Test Owner",
      email: "owner@example.test",
      password,
      ...(fresh ? { setupToken, organizationName: "Evidence lab" } : {}),
    },
  );
  yield* ready(setup.status);
  const listed = yield* api.request(owner, "GET", "/api/auth/organization/list");
  yield* ready(listed.status);
  const organizations = yield* body(Schema.Array(Organization), listed);
  if (organizations.length !== 1)
    return yield* new ActorsUnavailable({ message: "Expected one self-host organization" });
  const organization = organizations[0];
  if (!organization) return yield* Effect.die(new Error("Setup did not create an organization"));
  const join = (role: "admin" | "member") =>
    Effect.gen(function* () {
      const session = yield* api.session();
      if (!fresh) {
        const login = yield* api.request(session, "POST", "/api/auth/sign-in/email", {
          email: `${role}@example.test`,
          password,
        });
        if (login.status === 200) return session;
      }
      const invitation = yield* api.request(owner, "POST", "/api/auth/organization/invite-member", {
        email: `${role}@example.test`,
        role,
        organizationId: organization.id,
        resend: true,
      });
      yield* ready(invitation.status);
      const { id } = yield* body(Resource, invitation);
      const joined = yield* api.request(session, "POST", "/api/auth/self-host/register", {
        invitation: id,
        email: `${role}@example.test`,
        name: `Test ${role}`,
        password,
      });
      yield* ready(joined.status);
      return session;
    });
  return { owner, admin: yield* join("admin"), member: yield* join("member"), organization };
});
const OnboardingTeam = Schema.Struct({
  status: Schema.Literal("ready"),
  organizations: Schema.Array(Schema.Struct({ id: Schema.String, slug: Schema.String })),
});
const cloudFixture = Effect.gen(function* () {
  const target = yield* Target;
  if (target.fixtures === undefined || target.scenarioId === undefined)
    return yield* new FixtureFailed({
      operation: "Cloud scenarios require a runner-owned fixture capability",
    });
  const control = target.fixtures,
    id = target.scenarioId,
    label = target.scenarioLabel ?? "Interactive scenario";
  yield* Effect.addFinalizer(() => fixtureRequest(control, "/remove", { id }).pipe(Effect.orDie));
  return { target, control, id, label };
});

export const createOnboardingOwner = Effect.gen(function* () {
  const { control, id, label } = yield* cloudFixture;
  const clients = yield* Api;
  const user = (role: "owner" | "admin" | "member") =>
    fixtureRequest(control, "/user", { id, label, role }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(FixtureUser)),
      Effect.flatMap((value) =>
        clients
          .session(secret(value.user.cookies))
          .pipe(Effect.map((session) => ({ session, slug: value.slug, email: value.user.email }))),
      ),
    );
  return { owner: yield* user("owner"), user };
});

export const createTeamThroughOnboarding = () =>
  Effect.gen(function* () {
    const { owner, user } = yield* createOnboardingOwner;
    const clients = yield* Api;
    const traceId = randomBytes(16).toString("hex");
    const created = yield* clients.request(
      owner.session,
      "POST",
      "/api/onboarding/create",
      {
        name: owner.slug,
        logo: null,
      },
      { traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01` },
    );
    yield* ready(created.status);
    const { organizations } = yield* body(OnboardingTeam, created);
    const team = organizations[0];
    if (organizations.length !== 1 || team?.slug !== owner.slug)
      return yield* new ActorsUnavailable({
        message: "Onboarding did not create the scenario's team under its slug",
      });
    const invite = (role: "admin" | "member") =>
      Effect.gen(function* () {
        const joining = yield* user(role);
        const invited = yield* clients.request(
          owner.session,
          "POST",
          "/api/auth/organization/invite-member",
          { organizationId: team.id, email: joining.email, role, resend: true },
        );
        yield* ready(invited.status);
        const invitation = yield* body(Resource, invited);
        const accepted = yield* clients.request(
          joining.session,
          "POST",
          "/api/auth/organization/accept-invitation",
          { invitationId: invitation.id },
        );
        yield* ready(accepted.status);
        return joining.session;
      });
    return { owner: owner.session, organization: team, traceId, invite };
  });

const createCloudScenarioActors = Effect.gen(function* () {
  const { target, control, id, label } = yield* cloudFixture;
  const clients = yield* SessionClients;
  const value = yield* fixtureRequest(control, "/actors", { id, label }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(FixtureActors)),
  );
  if (value.origin !== target.metadata.origin || value.id !== target.scenarioId)
    return yield* new FixtureFailed({ operation: "Fixture origin or identity differs" });
  const client = (role: "owner" | "admin" | "member") =>
    Effect.gen(function* () {
      const actor = value.actors[role];
      if (Date.parse(actor.expiresAt) <= (yield* Clock.currentTimeMillis) + 60000)
        return yield* new FixtureFailed({ operation: "Fixture session expired" });
      return yield* clients.session(secret(actor.cookies));
    });
  const actors = {
    organization: value.organization,
    owner: yield* client("owner"),
    admin: yield* client("admin"),
    member: yield* client("member"),
  };
  yield* Effect.forEach(
    [actors.owner, actors.admin, actors.member],
    (actor) =>
      clients.request(actor, "POST", "/api/onboarding/prepare").pipe(
        Effect.retry({
          while: (error) => Schema.is(RequestFailed)(error) && error.reason === "deployment",
          schedule: Schedule.spaced("500 millis"),
          times: 20,
        }),
        Effect.flatMap((response) => ready(response.status)),
      ),
    { concurrency: 3 },
  );
  return actors;
});

const ready = (status: number) =>
  status === 200
    ? Effect.void
    : Effect.fail(new ActorsUnavailable({ message: `Actor setup responded ${status}` }));
class ActorsUnavailable extends Schema.TaggedError<ActorsUnavailable>()("ActorsUnavailable", {
  message: Schema.String,
}) {}
