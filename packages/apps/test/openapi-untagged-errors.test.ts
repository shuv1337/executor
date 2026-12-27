import { expect } from "@effect/vitest";
import { fixedAnswer, localHost, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./openapi-untagged-errors.verifies.ts";

const undeclaredDetail = "undeclared-upstream-detail";
const unvalidatedDetail = "unvalidated-upstream-detail";
const accountToken = "sites-account-token-4f9d2c";
const shortAccountPin = "k7Q2x";
const problemMedia = "application/problem+json";

const validationBody = {
  message: "The given data was invalid.",
  errors: { name: ["The name field is required."], php: ["The php field must be 8.3 or 8.4."] },
  exception: undeclaredDetail,
  trace: [{ file: `/srv/${undeclaredDetail}.php`, line: 42 }],
};

const bodyRepeatingAccountSecrets = {
  message: `The token ${accountToken} may not create sites.`,
  errors: {
    token: [`${accountToken} lacks the sites scope.`],
    pin: [`${shortAccountPin} is not the pin of this site.`],
  },
};

const problemWithoutItsId = {
  message: unvalidatedDetail,
  errors: { name: [unvalidatedDetail] },
};

const describedProblem = {
  message: "The site could not be created.",
  problemId: "site-quota",
  errors: { name: [undeclaredDetail] },
};

const refusalInAnotherShape = {
  error: { code: "site_forbidden", message: unvalidatedDetail },
};

const validationFailed = { $ref: "#/components/responses/ValidationFailed" };
const validationOrProblem = { $ref: "#/components/responses/ValidationOrProblem" };
const operation = (operationId: string, responses: Record<string, unknown>, signedIn = false) => ({
  get: {
    operationId,
    responses: { "200": { description: "The site." }, ...responses },
    ...(signedIn ? { security: [{ bearer: [], sitePin: [] }] } : {}),
  },
});

const securitySchemes = {
  bearer: { type: "http", scheme: "bearer" },
  sitePin: { type: "apiKey", in: "header", name: "x-site-pin" },
};

const untaggedValidationDocument = (origin: string) => ({
  openapi: "3.0.3",
  info: { title: "Sites", version: "1" },
  servers: [{ url: origin }],
  paths: {
    "/sites/invalid": operation("invalidSite", { "422": validationFailed }),
    "/sites/malformed": operation("malformedSite", { "422": validationFailed }),
    "/sites/refused": operation("refusedSite", {
      "400": validationFailed,
      "422": validationFailed,
    }),
    "/sites/owned": operation("ownedSite", { "422": validationFailed }, true),
    "/sites/problem": operation("problemSite", { "422": validationOrProblem }),
    "/sites/described": operation("describedSite", { "422": validationOrProblem }),
    "/sites/forbidden": operation("forbiddenSite", { "403": validationFailed }),
  },
  components: {
    securitySchemes,
    responses: {
      ValidationOrProblem: {
        description: "The input was invalid.",
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Validation" } },
          "Application/Problem+JSON; charset=utf-8": {
            schema: { $ref: "#/components/schemas/Problem" },
          },
        },
      },
      ValidationFailed: {
        description: "The input was invalid.",
        content: { "application/json": { schema: { $ref: "#/components/schemas/Validation" } } },
      },
    },
    schemas: {
      Problem: {
        type: "object",
        required: ["message", "problemId"],
        properties: { message: { type: "string" }, problemId: { type: "string" } },
      },
      Validation: {
        type: "object",
        required: ["message", "errors"],
        properties: {
          message: { type: "string" },
          errors: {
            type: "object",
            additionalProperties: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  },
});

const anonymousApp = `import { defineApp } from "apps";
import { liveOpenapiRouter } from "apps/openapi";
import configuration from "./openapi.json";
export default defineApp({}, async ({ cache, fetch, signal }) => ({
  tools: liveOpenapiRouter({ ...configuration, cache, fetch, ...(signal === undefined ? {} : { signal }) }),
}));`;

const appCallingAsOneAccount = `import { defineApp, defineProvider, object, secrets, string } from "apps";
import { liveOpenapiRouter } from "apps/openapi";
import configuration from "./openapi.json";
const service = defineProvider({
  name: "Sites",
  auth: { apiKey: secrets({ label: "API key", fields: object({ token: string(), pin: string() }) }) },
});
export default defineApp({ app: { accounts: { service } } }, async ({ app, cache, fetch, signal }) => ({
  tools: liveOpenapiRouter({
    ...configuration,
    cache,
    fetch,
    account: app.accounts.service,
    ...(signal === undefined ? {} : { signal }),
  }),
}));`;

const Failure = Schema.Struct({
  _tag: Schema.String,
  reason: Schema.String,
  response: Schema.optionalKey(Schema.Unknown),
  failure: Schema.optionalKey(
    Schema.Struct({
      source: Schema.String,
      errorName: Schema.String,
      code: Schema.String,
      message: Schema.String,
    }),
  ),
});

const Identified = Schema.fromJsonString(Schema.Struct({ id: Schema.String }));

const setup = (untaggedErrors?: ReadonlyArray<unknown>, signedIn = false) =>
  Effect.gen(function* () {
    const upstream = yield* startFixedServer({
      "/sites/invalid": fixedAnswer(422, validationBody),
      "/sites/malformed": fixedAnswer(422, {
        message: unvalidatedDetail,
        errors: unvalidatedDetail,
      }),
      "/sites/refused": fixedAnswer(400, validationBody),
      "/sites/owned": fixedAnswer(422, bodyRepeatingAccountSecrets),
      "/sites/problem": fixedAnswer(422, problemWithoutItsId, {
        contentType: `${problemMedia}; charset=utf-8`,
      }),
      "/sites/described": fixedAnswer(422, describedProblem, { contentType: problemMedia }),
      "/sites/forbidden": fixedAnswer(403, refusalInAnotherShape),
    });
    const host = yield* localHost;
    const client = yield* host.http();
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      client.execute(request).pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (text) => ({ status: response.status, text })),
        ),
        Effect.scoped,
      );
    const post = (path: string, body: unknown) =>
      HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(path), body);
    const release = yield* send(HttpClientRequest.get("/api/framework/release"));
    const { version } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
    )(release.text);
    const deployed = yield* send(
      post("/v1/apps/deploy", {
        owner: "local",
        name: "Sites",
        files: [
          { path: "index.ts", content: signedIn ? appCallingAsOneAccount : anonymousApp },
          {
            path: "openapi.json",
            content: JSON.stringify({
              source: { document: untaggedValidationDocument(upstream.url) },
              allowedOrigin: upstream.url,
              securitySchemes: signedIn ? securitySchemes : {},
              methods: signedIn
                ? {
                    apiKey: [
                      { scheme: "bearer", field: "token", part: "value", prefix: "" },
                      { scheme: "sitePin", field: "pin", part: "value", prefix: "" },
                    ],
                  }
                : {},
              oauth: [],
              ...(untaggedErrors === undefined ? {} : { untaggedErrors }),
            }),
          },
          {
            path: "package.json",
            content: JSON.stringify({ type: "module", dependencies: { apps: version } }),
          },
        ],
      }),
    );
    expect(deployed.status, deployed.text).toBe(200);
    const { app } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Struct({ app: Schema.Struct({ id: Schema.String }) })),
    )(deployed.text);
    if (signedIn) {
      const started = yield* send(
        post("/v1/account-connections", {
          owner: "local",
          target: { app: app.id, requirement: "service", scope: "app" },
        }),
      );
      expect(started.status, started.text).toBe(200);
      const connection = yield* Schema.decodeUnknownEffect(Identified)(started.text);
      const saved = yield* send(
        post("/v1/account-connections/submit", {
          connection: connection.id,
          method: "apiKey",
          label: "Sites",
          fields: { token: accountToken, pin: shortAccountPin },
        }),
      );
      expect(saved.status, saved.text).toBe(200);
    }
    const call = (tool: string) => send(post("/v1/tools/call", { app: app.id, tool, input: {} }));
    const fail = (tool: string) =>
      Effect.gen(function* () {
        const answer = yield* call(tool);
        expect(answer.status, answer.text).toBe(502);
        const failure = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Failure))(
          answer.text,
        );
        return { failure, text: answer.text };
      });
    return { call, fail, upstream };
  });

const genericFailure = (path: string, status: number, media = "application/json") => ({
  _tag: "ToolCallFailed",
  failure: {
    source: "service",
    errorName: "OpenapiError",
    code: "request",
    message: expect.stringMatching(
      new RegExp(
        `^GET ${path} responded with HTTP ${status} \\(${media.replace("+", "\\+")}(?:, \\d+ bytes)?\\), which matches no error with a message in the API's OpenAPI document\\.$`,
      ),
    ),
  },
});

tests(declarations, {
  "off-by-default": () =>
    Effect.gen(function* () {
      const { fail, upstream } = yield* setup();
      const { failure, text } = yield* fail("sites.invalidSite");
      expect(failure).toMatchObject(genericFailure("/sites/invalid", 422));
      expect(failure).not.toHaveProperty("response");
      expect(text).not.toContain(validationBody.message);
      expect(text).not.toContain("The name field is required.");
      expect(text).not.toContain(undeclaredDetail);
      expect(yield* upstream.requested).toEqual(["GET /sites/invalid"]);
    }),
  "selected-fields": () =>
    Effect.gen(function* () {
      const { fail, upstream } = yield* setup([{ status: 422, fields: ["errors", "trace"] }]);
      const { failure, text } = yield* fail("sites.invalidSite");
      expect(failure).toMatchObject({
        _tag: "ToolCallFailed",
        response: {
          code: "http_422",
          status: 422,
          message: `${validationBody.message}\nerrors: ${JSON.stringify(validationBody.errors)}`,
        },
      });
      expect(failure).not.toHaveProperty("failure");
      expect(text).not.toContain(undeclaredDetail);
      expect(yield* upstream.requested).toEqual(["GET /sites/invalid"]);
    }),
  "schema-mismatch": () =>
    Effect.gen(function* () {
      const { fail, upstream } = yield* setup([{ status: 422, fields: ["errors"] }]);
      const { failure, text } = yield* fail("sites.malformedSite");
      expect(failure).toMatchObject(genericFailure("/sites/malformed", 422));
      expect(failure).not.toHaveProperty("response");
      expect(text).not.toContain(unvalidatedDetail);
      expect(yield* upstream.requested).toEqual(["GET /sites/malformed"]);
    }),
  "account-secrets": () =>
    Effect.gen(function* () {
      const { fail, upstream } = yield* setup([{ status: 422, fields: ["errors"] }], true);
      const { failure, text } = yield* fail("sites.ownedSite");
      expect(failure).toMatchObject({
        _tag: "ToolCallFailed",
        response: {
          code: "http_422",
          status: 422,
          message:
            'The token [redacted] may not create sites.\nerrors: {"token":["[redacted] lacks the sites scope."],"pin":["[redacted] is not the pin of this site."]}',
        },
      });
      expect(text).not.toContain(accountToken);
      expect(text).not.toContain(shortAccountPin);
      expect(yield* upstream.requested).toEqual(["GET /sites/owned"]);
    }),
  "media-type": () =>
    Effect.gen(function* () {
      const { fail, upstream } = yield* setup([{ status: 422, fields: ["errors"] }]);
      const mismatched = yield* fail("sites.problemSite");
      expect(mismatched.failure).toMatchObject(genericFailure("/sites/problem", 422, problemMedia));
      expect(mismatched.failure).not.toHaveProperty("response");
      expect(mismatched.text).not.toContain(unvalidatedDetail);
      const described = yield* fail("sites.describedSite");
      expect(described.failure).toMatchObject({
        _tag: "ToolCallFailed",
        response: { code: "http_422", status: 422, message: describedProblem.message },
      });
      expect(described.text).not.toContain(undeclaredDetail);
      expect(yield* upstream.requested).toEqual(["GET /sites/problem", "GET /sites/described"]);
    }),
  "refused-detail": () =>
    Effect.gen(function* () {
      const { call, upstream } = yield* setup([{ status: 403, fields: ["errors"] }]);
      const answer = yield* call("sites.forbiddenSite");
      const refusal = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      )(answer.text);
      expect(refusal).toMatchObject({ _tag: "AppProviderFailed", reason: "rejected", status: 403 });
      expect(refusal).not.toHaveProperty("upstream");
      expect(answer.text).not.toContain(unvalidatedDetail);
      expect(answer.text).not.toContain(refusalInAnotherShape.error.code);
      expect(yield* upstream.requested).toEqual(["GET /sites/forbidden"]);
    }),
  "status-mismatch": () =>
    Effect.gen(function* () {
      const { fail, upstream } = yield* setup([{ status: 422, fields: ["errors"] }]);
      const { failure, text } = yield* fail("sites.refusedSite");
      expect(failure).toMatchObject(genericFailure("/sites/refused", 400));
      expect(failure).not.toHaveProperty("response");
      expect(text).not.toContain(validationBody.message);
      expect(text).not.toContain(undeclaredDetail);
      expect(yield* upstream.requested).toEqual(["GET /sites/refused"]);
    }),
});
