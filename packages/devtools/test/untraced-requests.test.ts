import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { devtoolsActionAtom, devtoolsStateAtom } from "../src/client.ts";
import declarations from "./untraced-requests.verifies.ts";

const origin = "http://127.0.0.1:1";
const traceHeaders = [
  "traceparent",
  "tracestate",
  "b3",
  "x-b3-traceid",
  "x-b3-spanid",
  "x-b3-sampled",
  "x-b3-flags",
] as const;

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly traced: ReadonlyArray<string>;
}

type Answer = (path: string) => Response;
const page: { sent: Array<Sent>; answer: Answer } = {
  sent: [],
  answer: () => new Response(null, { status: 404 }),
};
const recordingFetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const path = new URL(request.url).pathname;
  page.sent.push({
    method: request.method,
    path,
    traced: traceHeaders.filter((name) => request.headers.has(name)),
  });
  return Promise.resolve(page.answer(path));
};

const replace = (name: "fetch" | "location", value: unknown) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) Reflect.deleteProperty(globalThis, name);
        else Object.defineProperty(globalThis, name, previous);
      }),
  );

const answers = {
  operator: { kind: "operator", host: "self-host" },
  pairing: { kind: "pairing", host: "local", paired: false },
} as const;

tests(declarations, {
  "no-trace-headers": property(
    {
      host: Schema.Literals(["operator", "pairing", "absent"]),
      actions: Schema.Array(Schema.Literals(["operator", "pair"])).check(Schema.isMaxLength(3)),
    },
    ({ host, actions }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent: Array<Sent> = [];
          page.sent = sent;
          page.answer = (path) => {
            const body =
              path !== "/api/devtools"
                ? { status: true }
                : host === "absent"
                  ? null
                  : answers[host];
            return body === null
              ? new Response(null, { status: 404 })
              : new Response(JSON.stringify(body), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
          };
          yield* replace("location", { origin, pathname: "/" });
          yield* replace("fetch", recordingFetch);
          const registry = AtomRegistry.make();
          yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
          const state = yield* AtomRegistry.getResult(registry, devtoolsStateAtom, {
            suspendOnWaiting: true,
          });
          expect(state).toEqual(host === "absent" ? null : answers[host]);
          for (const kind of actions) {
            registry.set(devtoolsActionAtom, { kind });
            yield* AtomRegistry.getResult(registry, devtoolsActionAtom, {
              suspendOnWaiting: true,
            });
          }
          expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
            "GET /api/devtools",
            ...actions.map((kind) => `POST /api/devtools/${kind}`),
          ]);
          expect(sent.map(({ traced }) => traced)).toEqual(sent.map(() => []));
        }),
      ),
    { runs: 12 },
  ),
});
