import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
// external: npm leaves npm_config_tag unset both with no --tag and with --tag latest, and then publishes as latest whatever publishConfig says, so only an explicit --tag next passes.
const tag = process.env.npm_config_tag;
const fork = /^2\.\d+\.\d+-next\.\d+\.shuv\.(0|[1-9]\d*)$/u.test(manifest.version);
if ((!/^2\.\d+\.\d+-next\.\d+$/u.test(manifest.version) && !fork) || tag !== "next") {
  throw new Error(
    "Publish apps 2 as 2.x.y-next.N (or a private 2.x.y-next.N.shuv.M) with --tag next only: never latest, never beta.",
  );
}

if (fork) {
  const normalize = (value) => {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /(^|\.)(npmjs\.(org|com)|yarnpkg\.com)\.?$/u.test(url.hostname)
    )
      throw new Error("Fork apps 2 releases must never be published to public npm.");
    return url.href.replace(/\/+$/u, "");
  };
  if (
    process.env.npm_config_scope ||
    Object.keys(process.env).some((key) => /^npm_config_@[^:]+:registry$/iu.test(key))
  ) {
    throw new Error("Fork apps 2 releases refuse an npm scope or scoped registry setting.");
  }
  const configured = process.env.EXECUTOR_NPM_REGISTRY;
  const destination = process.env.npm_config_registry;
  if (
    !configured ||
    !destination ||
    normalize(configured) !== normalize(destination) ||
    (manifest.publishConfig?.registry &&
      normalize(configured) !== normalize(manifest.publishConfig.registry))
  ) {
    throw new Error(
      "Fork apps 2 releases require EXECUTOR_NPM_REGISTRY and --registry to name the same private registry.",
    );
  }
}
