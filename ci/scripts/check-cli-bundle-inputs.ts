import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { build, type BuildFailure, type BuildOptions, type Plugin } from "esbuild";
import {
  nodeRuntimeBuild,
  sourcePlugin,
  standaloneBuild,
} from "../src/implementation/recipes/runtime.ts";

const root = process.cwd();
const scratch = `${root}/.local/cli-bundle-inputs`;

const unbuilt: Plugin = {
  name: "unbuilt-products",
  setup(builder) {
    builder.onResolve({ filter: /^@executor-js\/local-web\/server$/ }, (args) => ({
      path: args.path,
      namespace: "unbuilt-product",
    }));
    builder.onLoad({ filter: /.*/, namespace: "unbuilt-product" }, () => ({
      contents: "export default undefined;",
      loader: "js",
    }));
  },
};

const barrel: Plugin = {
  name: "worker-bundler-barrel",
  setup(builder) {
    builder.onResolve({ filter: /^worker-bundler-barrel$/ }, (args) => ({
      path: args.path,
      namespace: "worker-bundler-barrel",
    }));
    builder.onLoad({ filter: /.*/, namespace: "worker-bundler-barrel" }, () => ({
      contents: 'export * from "@cloudflare/worker-bundler";',
      loader: "js",
      resolveDir: `${root}/packages/apps-host`,
    }));
  },
};

const isFailure = (cause: unknown): cause is BuildFailure =>
  cause instanceof Error && "errors" in cause && Array.isArray(cause.errors);

const errorsOf = (cause: unknown) =>
  isFailure(cause)
    ? cause.errors.map((error) =>
        error.location === null ? error.text : `${error.location.file}: ${error.text}`,
      )
    : [String(cause)];

const wasmRefusal = /No loader is configured for "\.wasm" files/u;

const check = (
  name: string,
  options: BuildOptions,
  entryPoints: NonNullable<BuildOptions["entryPoints"]>,
) =>
  Effect.promise(async () => {
    const passed: Array<string> = [];
    const problems: Array<string> = [];
    const plugins = [unbuilt, ...(options.plugins ?? [])];
    try {
      const bundled = await build({ ...options, write: false, metafile: true, plugins });
      const inputs = Object.keys(bundled.metafile.inputs).toSorted();
      const installer = /[/\\]worker-bundler[/\\]dist[/\\]installer-[^/\\]+\.js$/u;
      const taken = inputs.filter(
        (input) =>
          /[/\\]esbuild-wasm[/\\]/u.test(input) ||
          (/[/\\]@cloudflare[/\\]worker-bundler[/\\]/u.test(input) && !installer.test(input)),
      );
      if (!inputs.some((input) => installer.test(input)))
        problems.push(`the ${name} bundle does not read worker-bundler's installer chunk`);
      else if (taken.length === 0)
        passed.push(`the ${name} bundle takes only @cloudflare/worker-bundler's installer chunk`);
      for (const input of taken)
        problems.push(`the ${name} bundle reads ${input}, beyond worker-bundler's installer chunk`);
    } catch (cause) {
      for (const error of errorsOf(cause)) problems.push(`the ${name} bundle fails: ${error}`);
    }
    try {
      await build({
        ...options,
        entryPoints,
        write: false,
        metafile: true,
        logLevel: "silent",
        plugins: [barrel, ...plugins],
      });
      problems.push(
        `the ${name} bundle built worker-bundler's root barrel with its esbuild.wasm import; a .wasm import the bundle does not handle must fail it`,
      );
    } catch (cause) {
      const errors = errorsOf(cause);
      if (errors.length > 0 && errors.every((error) => wasmRefusal.test(error)))
        passed.push(`the ${name} bundle refuses an unhandled .wasm import`);
      else
        problems.push(
          `the ${name} bundle refused worker-bundler's root barrel for a reason other than its .wasm import: ${errors.join("; ")}`,
        );
    }
    return { passed, problems };
  });

const results = await Effect.runPromise(
  Effect.gen(function* () {
    const plugin = yield* sourcePlugin(root);
    const standalone = yield* standaloneBuild(root, `${scratch}/standalone-bundle.mjs`, plugin);
    const node = yield* nodeRuntimeBuild(root, `${scratch}/node-runtime`, plugin);
    return yield* Effect.all(
      [
        check("standalone", standalone, ["worker-bundler-barrel"]),
        check("node runtime", node, { barrel: "worker-bundler-barrel" }),
      ],
      { concurrency: 2 },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const line of results.flatMap((result) => result.passed)) console.log(line);
const problems = results.flatMap((result) => result.problems);
if (problems.length > 0) {
  console.error(
    `A CLI bundle may take only @cloudflare/worker-bundler's installer chunk (import it from @cloudflare/worker-bundler/installer) and must fail on a .wasm import it does not handle:\n  ${problems.join("\n  ")}`,
  );
  process.exit(1);
}
