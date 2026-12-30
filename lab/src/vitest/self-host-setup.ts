import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import type { TestProject } from "vitest/node";
import { repositoryRoot } from "../implementation/call-site.ts";
import { packForRegistry } from "../implementation/npm-registry.ts";
import { buildSelfHostImage } from "../implementation/self-host.ts";
import { resultsDirectory } from "../contracts/run.ts";

export const hostedSelfHostImageVariable = "LAB_HOSTED_SELF_HOST_IMAGE";

export default async function setup(project: TestProject) {
  let image = process.env[hostedSelfHostImageVariable];
  if (image === undefined || image === "") {
    const built = await Effect.runPromise(
      buildSelfHostImage({
        checkout: repositoryRoot,
        logFile: resolve(repositoryRoot, resultsDirectory, "hosted", "self-host-image.log"),
        builder: process.env.LAB_DOCKER_BUILDER?.trim() || "default",
      }).pipe(Effect.provide(NodeServices.layer)),
    );
    process.stdout.write(
      `lab: self-host image ${built.image.slice(0, 19)} ready in ${built.seconds} s.\n`,
    );
    image = built.image;
  }

  const scratch = await mkdtemp(resolve(tmpdir(), "executor-lab-hosted-"));
  const cleanup = () => rm(scratch, { recursive: true, force: true });
  try {
    const packed = await Effect.runPromise(
      packForRegistry({
        from: resolve(repositoryRoot, "packages/apps/dist"),
        out: resolve(scratch, "npm-registry"),
      }).pipe(Effect.provide(NodeServices.layer)),
    );
    project.provide("labHosted", { product: "self-host", image, registry: packed.directory });
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
