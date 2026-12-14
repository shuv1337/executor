import { expect } from "@effect/vitest";
import { hostedTestHost, openTestCli, tests } from "@executor-js/lab";
import { Effect, Redacted, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./cli-organization.verifies.ts";

const Minted = Schema.Struct({ key: Schema.String });
const Printed = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.String,
      status: Schema.optional(Schema.Number),
      message: Schema.String,
      recovery: Schema.optional(Schema.Struct({ action: Schema.String })),
    }),
  }),
);
const Whoami = Schema.fromJsonString(
  Schema.Struct({ organization: Schema.Struct({ id: Schema.String, slug: Schema.String }) }),
);
const Searched = Schema.fromJsonString(Schema.Struct({ items: Schema.Array(Schema.Unknown) }));
const Described = Schema.fromJsonString(
  Schema.Struct({
    items: Schema.Array(Schema.Unknown),
    missing: Schema.Array(Schema.Struct({ path: Schema.String })),
  }),
);
const Skills = Schema.fromJsonString(
  Schema.Struct({
    skills: Schema.Array(Schema.Struct({ app: Schema.Struct({ slug: Schema.String }) })),
  }),
);
const path = "tools.lab.ping";
const hint = "If this is a full-account access token, pass --organization <organization>";

const fixture = Effect.gen(function* () {
  const host = yield* hostedTestHost;
  const http = yield* host.http();
  const minted = yield* http.execute(
    HttpClientRequest.post("/api/auth/api-key/create").pipe(
      HttpClientRequest.bodyJsonUnsafe({ name: "full account" }),
    ),
  );
  expect(minted.status).toBe(200);
  const { key } = yield* minted.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Minted)));
  const cli = yield* openTestCli({ host: host.baseUrl });
  const pinned = Redacted.value(host.administratorCredential);
  const run = (args: ReadonlyArray<string>, environment: Record<string, string>) =>
    cli.run(args, { environment }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          const output = result.rawStdout + result.stderr;
          expect([key, pinned].some((secret) => output.includes(secret))).toBe(false);
        }),
      ),
    );
  return {
    host,
    cli,
    pinned,
    run,
    token: { EXECUTOR_ACCESS_TOKEN: key },
  };
});

tests(declarations, {
  "access-token-names-organization": () =>
    Effect.gen(function* () {
      const { host, cli, pinned, run, token } = yield* fixture;
      const { id, slug } = host.organization;
      const answered = <A>(
        args: ReadonlyArray<string>,
        schema: Schema.Codec<A, string>,
        environment = token,
      ) =>
        Effect.gen(function* () {
          const result = yield* run(args, environment);
          expect(result.exitCode).toBe(0);
          return yield* Schema.decodeUnknownEffect(schema)(result.rawStdout);
        });

      const byId = (yield* answered(["whoami", "--organization", id], Whoami)).organization;
      expect(byId.slug).toBe(slug);
      expect((yield* answered(["whoami", "--organization", slug], Whoami)).organization).toEqual(
        byId,
      );
      expect((yield* answered(["search", "ping", "--organization", slug], Searched)).items).toEqual(
        [],
      );
      expect(yield* answered(["describe", path, "--organization", id], Described)).toMatchObject({
        items: [],
        missing: [{ path }],
      });
      const skills = (yield* answered(["skills", "--organization", id], Skills)).skills;
      expect(skills.every((skill) => skill.app.slug === "executor")).toBe(true);
      if (host.product === "cloud") expect(skills.length).toBeGreaterThan(0);

      const relay = yield* cli.mcp(["mcp", "--organization", slug], { environment: token });
      expect(relay.connected).toBe(true);
      expect(yield* relay.tools).toContain("describe");

      expect(
        (yield* answered(["whoami"], Whoami, { EXECUTOR_ACCESS_TOKEN: pinned })).organization,
      ).toEqual(byId);
    }),
  "access-token-without-organization": () =>
    Effect.gen(function* () {
      const { host, pinned, run, token } = yield* fixture;
      const refused = (args: ReadonlyArray<string>, environment: Record<string, string> = token) =>
        Effect.gen(function* () {
          const result = yield* run(args, environment);
          expect(result.exitCode).toBe(1);
          const { error } = yield* Schema.decodeUnknownEffect(Printed)(result.rawStdout);
          expect(result.stderr).toContain(`Error: ${error.message}`);
          return error;
        });

      for (const args of [["whoami"], ["describe", path]]) {
        const error = yield* refused(args);
        expect(error).toMatchObject({ code: "McpForbidden", status: 403 });
        expect(error.message).toContain("does not name an organization");
        expect(error.message).toContain(hint);
        expect(error.recovery?.action).toContain("X-Executor-Organization");
      }

      const elsewhere = yield* refused(["describe", path, "--organization", "not-a-member"]);
      expect(elsewhere).toMatchObject({ code: "McpForbidden", status: 403 });
      expect(elsewhere.message).toContain("not a member");
      expect(elsewhere.message).not.toContain(hint);

      const local = yield* refused(["describe", path, "--organization", host.organization.id], {
        EXECUTOR_API_KEY: pinned,
      });
      expect(local).toEqual({
        code: "InputInvalid",
        message:
          "--organization works only with EXECUTOR_ACCESS_TOKEN or a sign-in to a hosted Executor, not with the local server or EXECUTOR_API_KEY.",
      });
    }),
});
