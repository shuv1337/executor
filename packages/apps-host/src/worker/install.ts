import { installDependencies } from "@cloudflare/worker-bundler";
import { defaultInstallLimits } from "../contracts/limits.ts";

export const installForBuild = (limits = defaultInstallLimits): typeof installDependencies => {
  const usage = { packages: 0, downloadBytes: 0, unpackedBytes: 0, entries: 0 };
  return (files, options) => installDependencies(files, { ...options, limits, usage });
};
