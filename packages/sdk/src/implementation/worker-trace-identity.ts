import { Effect } from "effect";

const encoder = new TextEncoder();
const digestLength = 16;

export const workerTraceIdentity = (app: string, name: string | null | undefined) =>
  name === null || name === undefined
    ? Effect.succeed("anonymous")
    : Effect.promise(() => crypto.subtle.digest("SHA-256", encoder.encode(name))).pipe(
        Effect.map(
          (bytes) =>
            `${app}:${Array.from(new Uint8Array(bytes), (byte) =>
              byte.toString(16).padStart(2, "0"),
            )
              .join("")
              .slice(0, digestLength)}`,
        ),
      );
