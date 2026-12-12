import { AlchemyContext } from "alchemy/AlchemyContext";
import { Effect } from "effect";
import cloud from "../alchemy.run.ts";
import { jobCrons } from "../src/contracts/job-crons.ts";

const stack = Effect.gen(function* () {
  if (!(yield* AlchemyContext).dev)
    return yield* Effect.die(new Error("Team installation requires Alchemy dev"));
  const compiled = yield* cloud;
  const api = compiled.bindings.Api ?? [];
  if (!api.some(({ data }) => data.crons?.includes(jobCrons.provisioning)))
    return yield* Effect.die(new Error("Expected the Api provisioning cron binding"));
  compiled.bindings.Api = api.filter(({ data }) => !data.crons);
  return compiled;
});

// external: Alchemy reads stack metadata from the Effect itself before it runs.
export default Object.assign(stack, {
  stackName: cloud.stackName,
  stage: Reflect.get(cloud, "stage"),
  providers: cloud.providers,
  state: cloud.state,
  secrets: cloud.secrets,
});
