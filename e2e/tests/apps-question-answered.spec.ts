import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { body, type Session } from "../support/api.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { Evidence } from "../support/evidence.ts";
import { keptClientApp } from "../support/kept-client-app.ts";
import { McpClient } from "../support/mcp-client.ts";
import { consentTo } from "../support/mcp-connections.ts";
import { selfHostAppsHostSetup } from "../support/self-host-apps.ts";
import { scenarios } from "../test-plan.ts";

const Answered = Schema.Struct({
  execution: Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Struct({ ok: Schema.Literal(true), value: Schema.String }),
  }),
});
const Pending = Schema.Struct({ status: Schema.String, requestId: Schema.String });

const questionListing = (name: string, reason: "unavailable" | "forbidden") =>
  keptClientApp(name).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content: file.content
            .replace("McpProtocol, McpServer", "McpProtocol, McpSchema, McpServer")
            .replace(
              "export const app = Layer.mergeAll(",
              `const listing = McpServer.visibility(({ method, target }) =>
  Effect.gen(function* () {
    if (method !== "tools/list" || target !== "ask") return true
    const session = yield* Effect.option(Session.current)
    if (session._tag === "None") return true
    ${
      reason === "unavailable"
        ? 'return yield* new McpSchema.InternalError({ message: "Member tools temporarily unavailable" })'
        : "return false"
    }
  }), { global: true })
export const app = Layer.mergeAll(listing,`,
            ),
        },
  );

layer(HostedLive, { excludeTestServices: true })("A new-format app's question", (it) => {
  it.effect(scenarios.selfHostAppsQuestionAnswered.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, actors, deploy, userOf, setAudience } = yield* selfHostAppsHostSetup;
        const mcp = yield* McpClient;
        const evidence = yield* Evidence;
        const app = yield* deploy(
          actors.owner,
          `Question ${randomUUID().slice(0, 8)}`,
          keptClientApp("question"),
        );
        yield* setAudience(app.id, { kind: "everyone" });
        const admin = yield* userOf(actors.admin);
        const member = yield* userOf(actors.member);
        const connect = (actor: Session, label: string) =>
          Effect.gen(function* () {
            const issued = yield* api.request(actor, "POST", "/api/auth/api-key/create", {
              name: `Question ${label}`,
            });
            expect(issued.status, JSON.stringify(issued.body)).toBe(200);
            const key = yield* body(
              Schema.Struct({ key: Schema.RedactedFromValue(Schema.String), id: Schema.String }),
              issued,
            );
            const client = yield* mcp.connect(key.key, `question-${label}`, {
              organization: actors.organization.id,
              mode: "model",
            });
            const send = (step: string, name: string, args: unknown) =>
              client.use(`${label}: ${step}`, (client, signal) =>
                client.callTool({ name, arguments: args as Record<string, unknown> }, undefined, {
                  signal,
                }),
              );
            return {
              ask: (step: string) =>
                Effect.flatMap(
                  send(step, "call", {
                    calls: { path: `tools[${JSON.stringify(app.slug)}].ask`, input: {} },
                  }),
                  (result) => Schema.decodeUnknownEffect(Pending)(result.structuredContent),
                ),
              resume: (
                step: string,
                requestId: string,
                response: { action: "accept"; content: { answer: string } } | { action: "cancel" },
              ) => send(step, "resume", { requestId, response }),
            };
          });
        const asAdmin = yield* connect(actors.admin, "admin");
        const asMember = yield* connect(actors.member, "member");
        const adminAsked = yield* asAdmin.ask("admin asks");
        const memberAsked = yield* asMember.ask("member asks");
        const memberAnswered = yield* asMember.resume("member answers", memberAsked.requestId, {
          action: "accept",
          content: { answer: "from the member" },
        });
        const adminAnswered = yield* asAdmin.resume("admin answers", adminAsked.requestId, {
          action: "accept",
          content: { answer: "from the admin" },
        });
        const fresh = yield* asMember.ask("member asks again");
        expect(fresh.status).toBe("input-required");
        const cancelled = yield* asMember.resume("member cancels", fresh.requestId, {
          action: "cancel",
        });
        yield* evidence.json("questions.json", {
          adminAsked,
          memberAsked,
          memberAnswered: memberAnswered.structuredContent ?? memberAnswered.content,
          adminAnswered: adminAnswered.structuredContent ?? adminAnswered.content,
          fresh,
          cancelled: cancelled.structuredContent ?? cancelled.content,
        });
        const valueOf = (result: { readonly [key: string]: unknown }) =>
          Effect.map(
            Schema.decodeUnknownEffect(Answered)(result["structuredContent"]),
            (answered) => answered.execution.value.value,
          );
        expect(yield* valueOf(memberAnswered)).toBe(`${member.id}:from the member`);
        expect(yield* valueOf(adminAnswered)).toBe(`${admin.id}:from the admin`);
        expect(cancelled.structuredContent).toMatchObject({
          status: "completed",
          execution: {
            ok: true,
            value: {
              ok: false,
              error: {
                kind: "ToolFailure",
                response: { message: "The question was cancelled, so the call stopped." },
              },
            },
          },
        });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.selfHostAppsQuestionReauthorization.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, actors, prefix, deploy, redeploy, linkKey } = yield* selfHostAppsHostSetup;
        const mcp = yield* McpClient;
        const owner = actors.owner;
        const app = yield* deploy(
          owner,
          `Question reauthorization ${randomUUID().slice(0, 8)}`,
          keptClientApp("question-reauthorization"),
        );
        const key = yield* linkKey(owner, app.id, "key", "Question fixture key");
        const created = yield* api.request(owner, "POST", `${prefix}/mcp-connections`, {
          id: randomUUID(),
          name: "Question reauthorization",
          apps: [{ app: app.id, runsAs: [{ kind: "account", id: key }], tools: { kind: "all" } }],
        });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        const connection = yield* body(
          Schema.Struct({ id: Schema.String, url: Schema.String }),
          created,
        );
        const consent = yield* consentTo(owner, connection.url);
        const client = yield* mcp.connect(yield* consent.tokens, "question-reauthorization", {
          connection: connection.id,
          mode: "model",
        });
        const ask = (step: string) =>
          client
            .use(step, (client, signal) =>
              client.callTool(
                {
                  name: "call",
                  arguments: {
                    calls: { path: `tools[${JSON.stringify(app.slug)}].ask`, input: {} },
                  },
                },
                undefined,
                { signal },
              ),
            )
            .pipe(
              Effect.flatMap((result) =>
                Schema.decodeUnknownEffect(Pending)(result.structuredContent),
              ),
            );
        const first = yield* ask("Open a question before an infrastructure failure");
        const second = yield* ask("Open another question before the tool becomes hidden");
        for (const [reason, pending] of [
          ["unavailable", first],
          ["forbidden", second],
        ] as const) {
          yield* redeploy(owner, app.id, questionListing("question-reauthorization", reason));
          const answered = yield* client.use(`Answer when ${reason}`, (client, signal) =>
            client.callTool(
              {
                name: "resume",
                arguments: {
                  requestId: pending.requestId,
                  response: { action: "accept", content: { answer: "my answer" } },
                },
              },
              undefined,
              { signal },
            ),
          );
          expect(JSON.stringify(answered.structuredContent ?? answered.content)).toContain(
            `The question could not be answered: ${reason}`,
          );
        }
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
});
