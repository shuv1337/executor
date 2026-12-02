import { defaultKeyHasher } from "@better-auth/api-key";
import {
  canonicalConnectionPolicy,
  type ConnectionPolicy,
} from "@executor-js/mcp-auth/connections";
import { Effect } from "effect";
import { AuthenticationUnavailable } from "../contracts/auth.ts";

export const mcpConnectionRevision = (
  generation: number,
  updatedAt: number,
  policy: ConnectionPolicy,
) =>
  Effect.tryPromise({
    try: () =>
      defaultKeyHasher(JSON.stringify([generation, updatedAt, canonicalConnectionPolicy(policy)])),
    catch: () => new AuthenticationUnavailable(),
  });
