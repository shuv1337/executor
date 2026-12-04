import { Effect } from "effect";
import {
  RegistryError,
  resolvePublication,
  SourceError,
  type AppCopySnapshot,
  type AppId,
  type Executor,
  type OwnerId,
  type PublicationReference,
  type Registry,
} from "@executor-js/sdk/core";
import type { RegistryStorage } from "./storage.ts";

export type OwnedCopySnapshot = AppCopySnapshot & {
  readonly stored: (file: {
    readonly path: string;
    readonly object: string;
  }) => Effect.Effect<Uint8Array, SourceError>;
};

export interface OwnedRegistry extends Registry {
  readonly copy: (
    reference: PublicationReference,
  ) => Effect.Effect<OwnedCopySnapshot, RegistryError>;
}

export const ownedRegistry = (
  storage: RegistryStorage,
  catalog: Executor["registry"],
  origin: string,
  sourcePath: string,
  access: { readonly owner: OwnerId; readonly apps?: readonly AppId[] },
): OwnedRegistry => {
  const readable = (name: string) =>
    Effect.gen(function* () {
      const row = yield* storage.get(name);
      if (
        row.owner !== access.owner ||
        (access.apps !== undefined && !access.apps.includes(row.app))
      )
        return yield* new RegistryError({ reason: "not-found" });
    });
  const snapshot = (name: string, commit: string) =>
    readable(name).pipe(Effect.andThen(catalog.snapshot({ name, commit })));
  const file = (name: string, commit: string, path: string) =>
    readable(name).pipe(Effect.andThen(catalog.file({ name, commit, path })));
  const registry: Registry = {
    origin,
    list: (name) => storage.list(name, access),
    icon: (name, commit) => readable(name).pipe(Effect.andThen(catalog.icon({ name, commit }))),
    snapshot,
    file,
    files: (name, commit) =>
      readable(name).pipe(Effect.as((path: string) => file(name, commit, path))),
  };
  return {
    ...registry,
    copy: (reference) =>
      Effect.gen(function* () {
        const found = yield* resolvePublication(registry, reference);
        return {
          ...found,
          stored: ({ path }) =>
            file(reference.package, reference.commit, path).pipe(
              Effect.mapError(() => new SourceError({ reason: "not-found" })),
            ),
          origin: {
            reference: new URL(
              `${sourcePath}?name=${encodeURIComponent(reference.package)}&commit=${encodeURIComponent(reference.commit)}`,
              origin,
            ).href,
            name: reference.package,
            commit: reference.commit,
          },
          activation: "deploy",
        };
      }),
  };
};
