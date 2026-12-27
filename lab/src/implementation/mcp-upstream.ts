import { createServer, type IncomingMessage, type Server } from "node:http";
import { Deferred, Effect, Schema } from "effect";
import type { McpOptions } from "../../../packages/mcp/src/index.ts";
import { approvalBackend } from "./in-process-mcp.ts";

export type McpUpstreamFault = "refuses" | "silent-session" | "drops-call" | "rejects-call";

export interface McpUpstream {
  readonly url: string;
  readonly received: () => ReadonlyArray<string>;
  readonly arrived: (method: string) => Effect.Effect<void>;
}

const Message = Schema.fromJsonString(
  Schema.Struct({ id: Schema.optional(Schema.Json), method: Schema.String }),
);

const bodyOf = (request: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

export const startMcpUpstream = (fault: McpUpstreamFault) =>
  Effect.gen(function* () {
    const received: Array<string> = [];
    const arrivals = new Map<string, Deferred.Deferred<void>>();
    const arrivalOf = (method: string) => {
      const known = arrivals.get(method);
      if (known !== undefined) return known;
      const created = Deferred.makeUnsafe<void>();
      arrivals.set(method, created);
      return created;
    };
    const server = yield* Effect.acquireRelease(
      Effect.callback<Server>((resume) => {
        const listening = createServer((request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405).end();
            return;
          }
          void bodyOf(request).then((text) => {
            const message = Schema.decodeUnknownOption(Message)(text);
            if (message._tag === "None") {
              response.writeHead(400).end();
              return;
            }
            const { id, method } = message.value;
            received.push(method);
            Effect.runSync(Deferred.succeed(arrivalOf(method), undefined));
            const answer = (result: Schema.Json) =>
              response
                .writeHead(200, { "content-type": "application/json", "mcp-session-id": "lab" })
                .end(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }));
            if (method === "initialize") {
              if (fault === "silent-session") return;
              return answer({
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "lab-upstream", version: "1" },
              });
            }
            if (method.startsWith("notifications/")) return response.writeHead(202).end();
            if (method === "tools/list")
              return answer({
                tools: [
                  {
                    name: "lookup",
                    description: "Look something up",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              });
            if (method === "tools/call") {
              if (fault === "drops-call") return request.socket.destroy();
              return response
                .writeHead(200, { "content-type": "application/json", "mcp-session-id": "lab" })
                .end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: id ?? null,
                    error: { code: -32602, message: "No such record" },
                  }),
                );
            }
            return response.writeHead(400).end();
          });
        });
        listening.keepAliveTimeout = 0;
        listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
      }),
      (listening) =>
        Effect.callback<void>((resume) => {
          listening.closeAllConnections();
          listening.close(() => resume(Effect.void));
        }),
    );
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    if (fault === "refuses")
      yield* Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      });
    const upstream: McpUpstream = {
      url: `http://127.0.0.1:${port}/mcp`,
      received: () => [...received],
      arrived: (method) => Deferred.await(arrivalOf(method)),
    };
    return upstream;
  });

export const mcpUpstreamBackend = (options: {
  readonly url: string;
  readonly kind: "query" | "mutation";
  readonly listing?: "live";
  readonly timeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly discoveryTimeoutMs?: number;
}) =>
  Effect.gen(function* () {
    const [core, { mcpClientEffect }, { McpError }, { callFailure }] = yield* Effect.promise(() =>
      Promise.all([
        import("../../../packages/sdk/src/core.ts"),
        import("../../../packages/apps/src/implementation/mcp.ts"),
        import("../../../packages/apps/src/contracts/mcp.ts"),
        import("../../../packages/sdk/src/implementation/tools.ts"),
      ]),
    );
    const { AppId, AppSlug, CallFailure, ToolName, ToolSearchListing, VersionId } = core;
    const base = yield* approvalBackend;
    const app = AppId.make("app_upstream");
    const version = VersionId.make("dpl_upstream");
    const tool = {
      app,
      version,
      name: ToolName.make("lookup"),
      description: "Look something up",
      inputSchema: { type: "object", properties: {} },
      readOnly: options.kind === "query",
    };
    const client = mcpClientEffect({
      url: options.url,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.connectTimeoutMs === undefined
        ? {}
        : { connectTimeoutMs: options.connectTimeoutMs }),
      ...(options.discoveryTimeoutMs === undefined
        ? {}
        : { discoveryTimeoutMs: options.discoveryTimeoutMs }),
    });
    const listed = (accounts: Parameters<McpOptions["backend"]["listTools"]>[0]["accounts"]) =>
      Effect.gen(function* () {
        const failed =
          options.listing === "live"
            ? yield* client.pipe(
                Effect.flatMap((source) => source.list),
                Effect.as(undefined),
                Effect.catch((error) => Effect.succeed(error)),
              )
            : undefined;
        return {
          version,
          accounts: accounts ?? { app: {} },
          routers:
            failed === undefined
              ? []
              : [{ path: "", ...(Schema.is(McpError)(failed) ? { error: failed } : {}) }],
          items: failed === undefined ? [tool] : [],
        };
      });
    const backend: McpOptions["backend"] = {
      ...base,
      listApps: () =>
        Effect.succeed([
          { id: app, slug: AppSlug.make("upstream"), name: "Upstream", activeVersion: version },
        ]),
      listTools: ({ accounts }) => listed(accounts),
      searchableTools: ({ accounts }) =>
        Effect.succeed({
          listing: ToolSearchListing.make(app),
          version,
          accounts: accounts ?? { app: {} },
          routers: [],
        }),
      searchableKept: (inputs) => Effect.succeed(inputs.map(() => undefined)),
      searchTools: ({ targets }) =>
        Effect.succeed({
          items: targets.map((_, target) => ({ target, also: [], tool })),
          remaining: 0,
          missing: [],
        }),
      callTool: ({ input }) =>
        client.pipe(
          Effect.flatMap((source) =>
            source.call("lookup", Schema.is(core.JsonObject)(input) ? input : {}, {}),
          ),
          Effect.map((value) => ({ status: "completed" as const, value: value as Schema.Json })),
          Effect.catch((error) => {
            if (!Schema.is(McpError)(error)) return Effect.die(error);
            const failure = core.operationMcpFailure({ app, version, tool: tool.name }, error);
            const reported = callFailure(options.kind === "query", true, 1)(failure);
            return Schema.is(CallFailure)(reported) ? Effect.fail(reported) : Effect.die(reported);
          }),
        ),
    };
    return backend;
  });
