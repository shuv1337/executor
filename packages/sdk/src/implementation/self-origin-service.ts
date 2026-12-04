import type { BindingHook } from "@alchemy.run/cloudflare-runtime/core";
import * as AlchemyPlugin from "@alchemy.run/cloudflare-runtime/core/Plugin";
import { Effect, Layer } from "effect";

const service = "executor:self-origin";
class SelfOriginService extends AlchemyPlugin.Service<SelfOriginService>()(
  "cloudflare-runtime/plugin/executor-self-origin",
) {}

export const selfOriginService = (address: string) =>
  Layer.succeed(SelfOriginService, {
    services: [{ name: service, external: { address, http: {} } }],
  });
export const selfOriginBinding: BindingHook = Effect.succeed({
  name: "SELF",
  service: { name: service },
});
