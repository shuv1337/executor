import { Effect, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Atom } from "effect/reactivity";
import { DevtoolsState, DevtoolsSuccess } from "./contracts.ts";

class DevtoolsUnavailable extends Schema.TaggedError<DevtoolsUnavailable>()(
  "DevtoolsUnavailable",
  {},
) {}

const runtime = Atom.runtime(
  Layer.merge(
    FetchHttpClient.layer,
    Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
  ),
);

export const devtoolsStateAtom = runtime.atom(
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get("/api/devtools");
    if (response.status === 404) return null;
    if (response.status !== 200) return yield* new DevtoolsUnavailable();
    return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(DevtoolsState)));
  }).pipe(Effect.mapError(() => new DevtoolsUnavailable())),
);

export type DevtoolsAction = { readonly kind: "operator" | "pair" };

export const devtoolsActionAtom = runtime.fn((action: DevtoolsAction) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(`/api/devtools/${action.kind}`).pipe(
        HttpClientRequest.bodyJsonUnsafe({}),
      ),
    );
    if (response.status !== 200) return yield* new DevtoolsUnavailable();
    yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(DevtoolsSuccess)));
  }).pipe(Effect.mapError(() => new DevtoolsUnavailable())),
);
