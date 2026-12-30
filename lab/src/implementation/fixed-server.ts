import { createServer } from "node:http";
import { Deferred, Effect, Ref } from "effect";
import { JourneyStepFailed } from "../contracts/journey.ts";
import type { HttpExchange } from "./http-recorder.ts";

export interface StandInExchange extends Omit<HttpExchange, "from"> {
  readonly from: string;
}

export interface FixedServer {
  readonly url: string;
  readonly requested: Effect.Effect<ReadonlyArray<string>>;
  readonly exchanges: Effect.Effect<ReadonlyArray<StandInExchange>>;
  readonly answer: (path: string, body: unknown) => Effect.Effect<void>;
  readonly hold: (
    path: string,
    matches?: (requestBody: unknown) => boolean,
  ) => Effect.Effect<{
    readonly arrived: Effect.Effect<void>;
    readonly release: Effect.Effect<void>;
  }>;
}

interface HeldResponse {
  readonly matches: (requestBody: unknown) => boolean;
  readonly arrived: Deferred.Deferred<void>;
  readonly released: Deferred.Deferred<void>;
}

const fixedAnswerTag: unique symbol = Symbol.for("@executor-js/lab/FixedAnswer");

export interface FixedAnswer {
  readonly [fixedAnswerTag]: true;
  readonly status: number;
  readonly body: unknown;
  readonly contentType?: string;
  readonly raw?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

export const fixedAnswer = (
  status: number,
  body: unknown,
  options: {
    readonly contentType?: string;
    readonly raw?: boolean | string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly [name: string]: unknown;
  } = {},
): FixedAnswer => ({
  [fixedAnswerTag]: true,
  status,
  body,
  ...options,
  raw: options.raw === true,
  headers:
    options.headers ??
    (Object.fromEntries(
      Object.entries(options).filter(
        ([key, value]) => key !== "contentType" && key !== "raw" && typeof value === "string",
      ),
    ) as Record<string, string>),
});

const isFixedAnswer = (value: unknown): value is FixedAnswer =>
  typeof value === "object" && value !== null && fixedAnswerTag in value;

const requestBody = (contentType: string | undefined, text: string): unknown => {
  if (contentType?.startsWith("application/x-www-form-urlencoded") === true)
    return Object.fromEntries(new URLSearchParams(text));
  if (contentType?.startsWith("application/json") === true) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return text;
};

export const startFixedServer = (
  routes: Readonly<Record<string, unknown>>,
  options: {
    readonly otherwise?: FixedAnswer;
    readonly name?: string;
    readonly recordBodies?: boolean;
    readonly methods?: ReadonlyArray<string>;
    readonly requiredHeaders?: Readonly<Record<string, string | undefined>>;
  } = {},
) =>
  Effect.gen(function* () {
    const served = new Map(Object.entries(routes));
    const held = new Map<string, HeldResponse>();
    const exchanges = yield* Ref.make<ReadonlyArray<StandInExchange>>([]);
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>, JourneyStepFailed>((resume) => {
        const opened = createServer((request, response) => {
          const chunks: Array<Buffer> = [];
          const respond = () => {
            const path = new URL(request.url ?? "/", "http://fixed-server").pathname;
            const found = served.get(path);
            const allowed = options.methods?.includes(request.method ?? "GET") ?? true;
            const admitted = Object.entries(options.requiredHeaders ?? {}).every(
              ([name, value]) => request.headers[name.toLowerCase()] === value,
            );
            const answer = !admitted
              ? fixedAnswer(403, { error: "access denied" })
              : !allowed
                ? fixedAnswer(405, { error: "method not allowed" })
                : isFixedAnswer(found)
                  ? found
                  : found !== undefined
                    ? fixedAnswer(200, found)
                    : (options.otherwise ?? fixedAnswer(404, { error: "not found" }));
            const sent = Buffer.concat(chunks).toString("utf8");
            const payload =
              sent === "" ? undefined : requestBody(request.headers["content-type"], sent);
            const write = () => {
              if (response.destroyed) return;
              Effect.runSync(
                Ref.update(exchanges, (all) => [
                  ...all,
                  {
                    from: options.name ?? "stand-in",
                    method: request.method ?? "GET",
                    path,
                    status: answer.status,
                    ...(options.recordBodies === true && sent !== ""
                      ? { requestBody: payload }
                      : {}),
                    ...(options.recordBodies === true ? { response: answer.body } : {}),
                  },
                ]),
              );
              const body =
                answer.raw === true &&
                (typeof answer.body === "string" || answer.body instanceof Uint8Array)
                  ? answer.body
                  : JSON.stringify(answer.body);
              response.writeHead(answer.status, {
                "content-type": answer.contentType ?? "application/json",
                ...answer.headers,
              });
              response.end(body);
            };
            const waiting = held.get(path);
            if (waiting === undefined || !waiting.matches(payload)) return write();
            held.delete(path);
            response.once("close", () =>
              Effect.runSync(Deferred.succeed(waiting.released, undefined)),
            );
            Effect.runSync(Deferred.succeed(waiting.arrived, undefined));
            void Effect.runPromise(Deferred.await(waiting.released)).then(write);
          };
          if (options.recordBodies !== true && held.size === 0) return respond();
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", respond);
        });
        opened.once("error", (error) =>
          resume(
            Effect.fail(
              new JourneyStepFailed({
                surface: "cli",
                step: "start a fixed-answer server",
                detail: error.message,
              }),
            ),
          ),
        );
        opened.listen(0, "127.0.0.1", () => resume(Effect.succeed(opened)));
      }),
      (opened) =>
        Effect.callback<void>((resume) => {
          opened.closeAllConnections();
          opened.close(() => resume(Effect.void));
        }),
    );
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return {
      url: `http://127.0.0.1:${port}`,
      requested: Ref.get(exchanges).pipe(
        Effect.map((all) => all.map((exchange) => `${exchange.method} ${exchange.path}`)),
      ),
      exchanges: Ref.get(exchanges),
      answer: (path, body) =>
        Effect.sync(() => {
          held.delete(path);
          served.set(path, body);
        }),
      hold: (path, matches = () => true) =>
        Effect.gen(function* () {
          const arrived = yield* Deferred.make<void>();
          const released = yield* Deferred.make<void>();
          held.set(path, { matches, arrived, released });
          return {
            arrived: Deferred.await(arrived),
            release: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
          };
        }),
    } satisfies FixedServer;
  });
