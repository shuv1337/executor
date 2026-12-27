import { Effect, Layer, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiGroup } from "effect/http-api";
import type { SqlClient } from "effect/sql";
import type { ActiveDeployment } from "../../../packages/apps-host/src/node/storage.ts";
import { inProcessMcp, routerBackend } from "./in-process-mcp.ts";

export const inProcessAppHostCalls = Effect.gen(function* () {
  const [
    { PLATFORM_STOP_HEADER, platformStops },
    { CALL_HEADER },
    { makeAppsHost },
    { makeControlPlane },
    { AppsHostPlane },
    { appsHostBackend },
    { withRequestLookups },
    { HostedTools, CallFailures },
    { CurrentOrganization, CurrentOrganizationNamespace, OrganizationId, RequireOrganization },
    { ToolCallId },
    { AppNotDeployed, AppId, ApprovalRequestId, OwnerId, ToolName, ToolsGroup, VersionId },
  ] = yield* Effect.promise(() =>
    Promise.all([
      import("../../../packages/apps-host/src/contracts/host-api.ts"),
      import("../../../packages/apps-next/src/contract.ts"),
      import("../../../packages/apps-host/src/node/host-client.ts"),
      import("../../../packages/apps-host/src/node/control-plane.ts"),
      import("../../../packages/apps-host/src/node/executor.ts"),
      import("../../../packages/apps-host/src/node/gateway.ts"),
      import("../../../packages/apps-host/src/node/request-deployments.ts"),
      import("../../../apps/hosted/server/src/contracts/tools.ts"),
      import("../../../apps/hosted/server/src/contracts/organization.ts"),
      import("../../../apps/hosted/server/src/contracts/tool-call-log.ts"),
      import("../../../packages/sdk/src/core.ts"),
    ]),
  );
  const app = AppId.make("app_lab");
  const tool = ToolName.make("read");
  const requestId = ApprovalRequestId.make("apr_00000000-0000-4000-8000-000000000001");
  const identity = { user: { id: "member" }, organization: { id: "lab" } };
  const deployment: ActiveDeployment = {
    app,
    id: "dpl_1",
    build: "bld_1",
    owner: "organization:lab",
    source_commit: null,
    instructions: null,
    unavailable: null,
    skills: [],
    mcp_path: "/mcp",
    public_paths: [],
    tools_ttl_ms: null,
    listed_at: null,
    refreshed_at: null,
    needs_setup: null,
    created_at: new Date(0),
    description: null,
    per_member: false,
    deploying: false,
  };
  const nextDeployment = { ...deployment, id: "dpl_2", build: "bld_2" };
  let active = deployment;
  let runningBuild = deployment.build;
  let legacyStop = false;
  let question:
    | { readonly stop: "VersionChanged" | "NotStarted"; asked: boolean; answered: boolean }
    | undefined;
  const sent: Array<{ build: string; via: string }> = [];
  const host = makeAppsHost(
    {
      origin: "http://app-host.test",
      secret: "lab-host-secret",
      socket: () => {
        throw new Error("Unexpected app-host socket");
      },
      send: async (request) => {
        if (new URL(request.url).pathname.endsWith("/records"))
          return Response.json({ ok: true, value: true });
        const rpc = (await request.json()) as { readonly id: number; readonly method: string };
        if (rpc.method !== "tools/call") throw new Error(`Unexpected MCP request: ${rpc.method}`);
        const { build, via } = JSON.parse(request.headers.get(CALL_HEADER) ?? "{}") as {
          readonly build: string;
          readonly via: string;
        };
        sent.push({ build, via });
        if (build !== runningBuild) {
          active = nextDeployment;
          const { tag, message } = platformStops.versionChanged();
          return Response.json(
            { message },
            { status: 409, headers: { [PLATFORM_STOP_HEADER]: legacyStop ? "NotStarted" : tag } },
          );
        }
        if (question?.answered === true && question.stop === "NotStarted")
          return Response.json(
            { message: platformStops.notStarted("the app host was reset").message },
            { status: 503, headers: { [PLATFORM_STOP_HEADER]: "NotStarted" } },
          );
        if (question !== undefined && !question.asked) {
          question.asked = true;
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "input_required",
              inputRequests: {
                confirm: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Continue?",
                    requestedSchema: { type: "object", properties: {} },
                  },
                },
              },
              requestState: "step-1",
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: runningBuild }] },
        });
      },
    },
    {} as Parameters<typeof makeAppsHost>[1],
  );
  const real = yield* makeControlPlane({
    host: Effect.succeed(host),
    sql: {} as SqlClient.SqlClient,
    toolSearch: {} as Parameters<typeof makeControlPlane>[0]["toolSearch"],
    appUrl: () => Effect.succeed("http://app.test"),
    identity: () => identity,
    background: () => Effect.void,
  }).pipe(Effect.provide(Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto)));
  const invocation = {
    app,
    owner: OwnerId.make(deployment.owner),
    version: VersionId.make(deployment.id),
    tool,
    kind: "query",
    input: {},
    accounts: { app: {}, user: {} },
  } as const;
  const saved = {
    id: requestId,
    app,
    tool,
    deployment: deployment.id,
    input: {},
    caller: identity,
    issuer: null,
    origin: null,
    revision: null,
    human: false,
    expires_at: null,
    expired: false,
  };
  let available = true;
  const plane = {
    ...real,
    active: () => Effect.sync(() => active),
    tool: () =>
      Effect.succeed({
        name: tool,
        description: "Read the build",
        inputSchema: { type: "object", properties: {} },
        readOnly: question === undefined,
      }),
    freshenLater: () => Effect.void,
    approvals: {
      ...real.approvals,
      read: (id: string) => Effect.succeed(id === requestId ? saved : undefined),
      claim: (id: string) =>
        Effect.sync(() => {
          if (id !== requestId || !available) return undefined;
          available = false;
          return saved;
        }),
    },
  };
  const discovery = yield* routerBackend(["lab"], () => "Lab");
  const gateway = appsHostBackend(
    { [AppsHostPlane]: plane } as never,
    { ...discovery, callTool: () => Effect.fail(new AppNotDeployed({ app })) },
    { restrict: (backend) => backend, caller: Effect.succeed(identity) },
  );
  const Api = HttpApi.make("app-host-calls").add(
    HttpApiGroup.make("tools").add(HostedTools.endpoints.call, ToolsGroup.endpoints.resume),
  );
  const knownCallFailure = Schema.is(Schema.Union(CallFailures.errors));
  const routes = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(
      HttpApiBuilder.group(Api, "tools", (handlers) =>
        handlers
          .handle("call", ({ params, payload }) =>
            gateway.callTool({ app: params.app, ...payload }).pipe(
              Effect.map((result) => (result.status === "completed" ? result.value : null)),
              Effect.mapError((error) =>
                CallFailures.withReference(error, ToolCallId.make("call_00000000000000")),
              ),
              Effect.catch((error) =>
                knownCallFailure(error) ? Effect.fail(error) : Effect.die(error),
              ),
            ),
          )
          .handle("resume", ({ payload }) =>
            gateway
              .resumeInvocation(
                {
                  status: "approval-required",
                  requestId: payload.requestId,
                  invocation,
                  elicitation: {
                    mode: "form",
                    message: "",
                    requestedSchema: { type: "object", properties: {} },
                  },
                  expiresAt: 0,
                },
                payload.response,
                question === undefined
                  ? undefined
                  : {
                      elicitation: () =>
                        Effect.sync(() => {
                          if (question === undefined) return { action: "cancel" as const };
                          question.answered = true;
                          if (question.stop === "VersionChanged")
                            runningBuild = nextDeployment.build;
                          return { action: "accept" as const, content: {} };
                        }),
                    },
              )
              .pipe(Effect.orDie),
          ),
      ).pipe(
        Layer.provide(
          Layer.succeed(RequireOrganization, (effect) =>
            effect.pipe(
              Effect.provideService(CurrentOrganization, {
                organization: OrganizationId.make(identity.organization.id),
                owner: invocation.owner,
                role: "owner",
              }),
              Effect.provideService(
                CurrentOrganizationNamespace,
                Effect.succeed(identity.organization.id),
              ),
            ),
          ),
        ),
      ),
    ),
    Layer.provide(HttpServer.layerServices),
  );
  const http = yield* Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (served) => Effect.promise(() => served.dispose()),
  );
  const post = (path: string, payload: object) =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        http.handler(
          new Request(`http://executor.test${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        ),
      );
      const body: unknown = yield* Effect.promise(() => response.json().catch(() => null));
      return { status: response.status, body };
    });
  const mcpCall = (name: string, args: object) =>
    inProcessMcp({
      withRequestScope: withRequestLookups,
      backend: {
        ...discovery,
        hintAppBySlug: (slug) =>
          discovery.listApps().pipe(
            Effect.map((apps) => apps.find((app) => app.slug === slug)),
            Effect.orDie,
          ),
        callTool: gateway.callTool,
      },
    }).pipe(
      Effect.flatMap((client) => client.call(name, args)),
      Effect.map(({ structuredContent }) => structuredContent),
    );
  return {
    sent,
    deploy: Effect.sync(() => {
      active = nextDeployment;
      runningBuild = active.build;
    }),
    changeBuildAtDispatch: (legacy = false) =>
      Effect.sync(() => {
        runningBuild = nextDeployment.build;
        legacyStop = legacy;
      }),
    writeAsksThenStops: (stop: "VersionChanged" | "NotStarted") =>
      Effect.sync(() => {
        question = { stop, asked: false, answered: false };
      }),
    call: post(`/api/organizations/lab/apps/${app}/tools/call`, { tool, input: {} }),
    resume: post("/v1/tools/resume", { requestId, response: { action: "accept" } }),
    mcp: mcpCall("call", { calls: { path: `tools.lab.${tool}`, input: {} } }),
    execute: (code: string) => mcpCall("execute", { code }),
  };
});
