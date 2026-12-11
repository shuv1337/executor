# apps (2, prerelease)

The framework for Executor's new-format apps, written with Effect: tools, routes,
a page, workflows, scheduled jobs, settings and accounts.

This prerelease is published under the `next` tag only. Install the exact
version your Executor host runs:

```sh
npm install --save-exact apps@2.0.0-next.4 effect@4.1.6
```

Do not install `apps@latest`: that tag is an unrelated, earlier package. The
`beta` tag is today's app format.

The authoring guide is the `app-authoring` skill that Executor serves to agents.

## Fork builds on a private registry

The Executor fork publishes its own build of `apps` 2 only to its private
registry, never to public npm. A fork build is this package's version plus
`.shuv.M`, such as `2.0.0-next.4.shuv.1`. It is applied only to the staged
package: the checkout's `package.json`, and the version every host reports,
stay at the upstream version.

- `stage.mjs` refuses an `APPS_NEXT_FORK_VERSION` that is not the checkout's
  version plus `.shuv.M` (no leading zeros). For a fork build it checks
  `EXECUTOR_NPM_REGISTRY` with the guard's own rule (`private-registry.mjs`:
  http or https, no credentials, query or hash, not public npm) before writing
  anything, and pins the staged `publishConfig.registry` to it.
- `check-publish.mjs` refuses a fork version unless `EXECUTOR_NPM_REGISTRY` is
  set and npm's destination (`--registry` and `publishConfig.registry`) names
  that same registry, which must not be npmjs.org or yarnpkg.com, and refuses
  an npm `scope`. Every version, fork or upstream, needs exactly `--tag next`,
  so a publish never moves `beta` (today's format, such as
  `apps@0.0.1-beta.148.shuv.1`) or `latest`. Other public mirrors are not
  recognized by name: the private publisher credentials are what keep a fork
  build off them.
- `publish.mjs` runs that policy itself against the staged directory, with
  the destination and tag it then passes to `npm publish`, and refuses a fork
  build when npm's resolved config has a `scope` or any `@scope:registry`
  setting. It always publishes the staged directory.
  From this directory, `node publish.mjs --check <staged directory>` runs only this check.

npm does not run `prepublishOnly` when publishing a tarball or with
`--ignore-scripts`, and nothing in the package can stop that. Never publish or
hand out the packed fork tarball; publish only through `publish.mjs`.

Publish from a clean checkout of the commit to ship, with the registry
reachable on loopback through an SSH tunnel to its container on the registry
host (port 4873; the host and container address are in the private inventory,
not this repository) and the existing publisher npmrc. That npmrc's auth line
must name the URL npm publishes to; if it names the registry another way, run
the same steps where that URL is reachable, with `EXECUTOR_NPM_REGISTRY` set to
`<private-registry-url>`.

```sh
ssh -N -L 127.0.0.1:14873:<registry container address>:4873 <registry host> &
export EXECUTOR_NPM_REGISTRY=http://127.0.0.1:14873
export NPM_CONFIG_USERCONFIG=/path/to/publisher.npmrc # existing; never print it
export APPS_NEXT_FORK_VERSION=2.0.0-next.4.shuv.1
export TMPDIR="$HOME/.cache/agent-ws/apps-next-publish" # mkdir it first

# Before: the version is absent (E404), and record the tags.
npm view apps@2.0.0-next.4.shuv.1 version --registry "$EXECUTOR_NPM_REGISTRY"
npm view apps dist-tags --json --registry "$EXECUTOR_NPM_REGISTRY" > "$TMPDIR/tags-before.json"

cd packages/apps-next
node scripts/publish.mjs --dry-run
node scripts/publish.mjs --publish
unset APPS_NEXT_FORK_VERSION # later stages are upstream builds again
```

`publish.mjs` stages and packs the package, checks the policy, runs the
fresh-project check on the tarball, then runs `npm publish <staged> --tag next
--registry "$EXECUTOR_NPM_REGISTRY"`, where npm's `prepublishOnly` runs the
packaged guard again. A published version is never replaced: after a failed or
interrupted publish, inspect the registry before retrying.

Verify after publishing:

```sh
npm view apps@2.0.0-next.4.shuv.1 version dist.integrity --registry "$EXECUTOR_NPM_REGISTRY"
npm view apps dist-tags --json --registry "$EXECUTOR_NPM_REGISTRY" > "$TMPDIR/tags-after.json"
# beta and latest are unchanged; next names 2.0.0-next.4.shuv.1.
diff <(jq '{beta, latest}' "$TMPDIR/tags-before.json") <(jq '{beta, latest}' "$TMPDIR/tags-after.json")
jq -r .next "$TMPDIR/tags-after.json"

# An author's tsc sees the fork's additions.
cp -R template "$TMPDIR/author" && cd "$TMPDIR/author"
cat > author.ts <<'TS'
import { Effect, Schema } from "effect";
import { Ask, Session } from "apps";

export const approve = Ask.human({
  message: "Approve this change?",
  schema: Schema.Struct({ approved: Schema.Boolean }),
});

export const connectionId = Session.current.pipe(Effect.map((session) => session.connection?.id));
TS
npm install --no-audit --no-fund --save-exact --registry "$EXECUTOR_NPM_REGISTRY" apps@2.0.0-next.4.shuv.1
npx tsc --noEmit
```
