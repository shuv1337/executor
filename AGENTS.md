# Working on Executor

Follow the architecture and testing rules below. Read [fork sync guidance](notes/fork-sync.md) and [fork migration numbering](notes/fork-migration-numbering.md) before an upstream catch-up.

## Boundaries & architecture

- **Effect v4 internally, ordinary values and Promises at public SDK / `apps` author boundaries.** Derive author callback types from native contracts; compose Effects directly inside the library.
- **Product-owned authorization.** Core SDK ownership is a lookup primitive, not permission enforcement. Share capabilities and UI views without forcing hosted organizations into local or adding `isCloud` flags.
- **Migrations must keep the app online.** Cloud migrations run before the replacement server deploys; a failed deploy does not roll back SQL. Add schema first, deploy code that uses it, drop obsolete fields in a later release. Never drop/rename a required column before replacement deploys, never add a maintenance Worker, never reset data or relabel a schema version. Verify fresh setup, retained data, repeat runs, and rollback on real adapters ([fork migration numbering](notes/fork-migration-numbering.md)).

### Self-host maintenance and rollout checks

A single-instance self-host can take a scheduled outage for migrations.
This is operator procedure; migration code still follows the online sequence.
Stop it before copying or migrating its product volume, keep the complete backup and
previous image, and start only one server on that volume. Cloud still needs the
online migration sequence above.

Use `GET /health` and provider probes that do not change provider or Executor
state for read-only verification. Mark authenticated checks that record audit
events or PAT usage, and checks that change product or provider data, as
mutating; run them against isolated test data or as authorized post-rollout
checks. See the [self-host runbook](apps/hosted/self-host/README.md#single-instance-maintenance-and-rollout-verification).

## Tests

- **Every product change is proven from what a person or agent sees.** Add or change its behavior in the feature map, then prove it with a journey or a test that ships a break, or block it with the reason. The pieces: [feature map](journeys/src/features/README.md), [journeys](journeys/README.md), [lab](lab/README.md), [test policy](policy/README.md), [gate and proof](ci/README.md).
- Tests live in a `test/` directory beside the `src/` they verify and run on vitest through `bun run test` (one package or file: `bun run test <path>`); hosted tests under `test/hosted/` run with `bun run test:hosted`. Journeys live in `journeys/` and run with `bun run journeys`. The harness for both is `lab/` (`@executor-js/lab`).
- **The same commit always gives the same result.** A test or journey is never retried, re-run on failure, skipped, focused or marked todo.
- **Never wait on wall-clock time.** No sleeps, timers, polling or time budgets. A test waits on `host.clock.advance`, `host.clock.fork` for work that waits on the clock, `host.background.run`, or a completion the product exposes. A journey waits on the landmark an action leads to and on the page's settle marks; when a page gives no signal, add one in the product or block the behavior. Timeouts only detect hangs.
- **One clock, owned by the test.** Time comes from `host.clock`. If the product reads time the clock cannot reach, the test is blocked on a missing product seam: report it, never work around it. Journeys have no clock: behavior that needs time passing is proven by a test.
- **No network.** Only loopback and registered stand-ins (`egress.standIn`, or a stand-in a journey declares); anything else fails the run and names the URL. `bun run test`, `test:hosted`, `journeys` and `surface` run in a loopback-only network namespace (`scripts/no-network.ts`): any name lookup or connection beyond loopback by any process they start fails the run and names the address and the process (record: `network.json` beside `run.json`). Defaults that reach the internet are turned off for every process the lab starts in `lab/src/contracts/offline.ts`. Where the machine allows no namespace the run says loudly that it had a network, and under CI it refuses; such a run is not a no-network result: get one with `bun run remote` (upstream only). Images the suites build from or start must be on the machine first: `bun run images:pull`.
- **No shared state.** Every test and journey gets its own host or instance, data directory, port and database, and passes in any order with any number of workers. Order is shuffled every run and the seed is printed; replay with `LAB_SEED=<seed>`. Every Cloud journey that runs `executor login` lives in `journeys/test/cli-sign-in.journey.ts`, because the CLI keeps sign-ins per host.
- **Assert on structure.** Compare normalised data (`host.normaliser`; snapshots, accessibility trees and transcripts are normalised automatically): ids by order of first appearance, times relative to the start. Never raw ids, raw timestamps or pixels.
- **Through a public surface only.** A test reaches the product through HTTP, MCP, the CLI or the UI, never by importing implementation: it imports `@executor-js/lab`, its sibling `.verifies.ts`, `expect`, `effect` and `src/contracts/` modules (lint `test-policy/through-surface`). The only exception is an invariant over a pure rule, written as a `property`, listed with its rule and why no surface shows it in `policy/src/invariants.ts`.
- **Everything names what it verifies.** `x.test.ts` registers its tests with `tests(declarations, bodies)` from `./x.verifies.ts`, which names for each a feature-map behavior or an entrypoint of `surface/entrypoints.txt`, its invariant, or its check. A journey's declaration names its behaviors in `proves`. Both are typed: a typo is a compile error, and when what they name goes, `bun run tests:check` or `bun run features:check` fails until they go too. Coverage is generated into `policy/coverage.md` by `bun run tests` and `surface/journeys.md` by `bun run features`.
- **Everything ships a break.** A break is a patch under which the test or journey fails where it says: `test/breaks/<test id>.patch` with `{ "fails": "assertion" | "snapshot", "why" }`, proved by `bun run tests:break <test id>`; `journeys/breaks/<journey id>.patch` with `{ "fails": "<checkpoint or transcript>", "why" }`, proved by `bun run journeys:breaks <journey id>`. `tests:check` and `features:check` fail when a break is missing or no longer applies.
- **Same commit, same result.** A property checks the same generated inputs on every run of a commit: its seed comes from its test id, not from the run. Cases it once failed on are recorded and replayed first, and a known product defect lives in the test's known-defect list with its smallest case, printed in `policy/coverage.md`, until it is fixed. New inputs are tried outside the gate with `bun run explore`.
- **Admission before gating.** A new or changed test file or journey gates only after it passes every run of admission across the conditions in `ci/src/contracts/admission.ts` (`bun run test:admission <files>` for tests; the gate admits journeys). To run one of the gate's journey units yourself before pushing: `bun run remote --size xlarge -- bun run ci gate admission --kind journeys --file <journey file> --members <journey,…> --cell <0-5> --runs <n> --sized-to-this-machine --out /tmp/admission` (upstream only). It sizes the unit to the machine it is on and says so in its first line, records nothing, and is refused inside the gate's own jobs; it shows whether the unit passes in that condition, not how long the gate takes. `--out` has to be outside any checkout, because a journey run refuses to write evidence inside one. On a smaller machine fewer runs fit at once (a Cloud journey runs one at a time in 31 GB) and the unit stops at its deadline, so pass `--deadline-seconds <n>` when you need every one of `--runs`.
- **Never bend a test or journey to pass.** A product defect, or a disagreement between the map and the product, is blocked with its seam in the files `journeys/src/journeys/blocked.ts` lists and reported, never waited out or recorded as right.

- **Test failures:** never re-run a failed test or job to get a pass. Replay its printed seed and matrix cell locally; a failure that does not reproduce is still a defect in the test or the product. A gate run with no verdict because machines could not be prepared (a step before their own command failed, and nothing that ran failed) has no failed test: running those machines again, with a new push or "re-run failed jobs", is not a re-run of a failed test.

## Fork security scenarios

The fork also keeps its E2E harness in `e2e/` and native Go regression tests. Run only named E2E scenarios locally; fork CI runs the security lanes.

Use `bun run fork:breaks --list` to find a fork break and `bun run fork:breaks --check`
to check coverage and patch applicability. Prove one by name, for example
`bun run fork:breaks hook-run`. See [fork break prerequisites](e2e/breaks/README.md).
Keep `bun run tests:break` for declared policy tests.

### Fork checks and tests

`bun run remote` is upstream-only. It talks to `boat.dev` with `BOAT_API_KEY`; when
that is not set, `scripts/remote.ts` falls back to `agent-vault` to read the key from
upstream's `Agents` vault. Fork checkouts (`shuv1337/executor`) do not have that
vault, so `bun run remote status` fails there. Do not use it from a fork checkout.
Instead run targeted checks locally under `nice -n 19` and let
[.github/workflows/fork-ci.yml](.github/workflows/fork-ci.yml) run the checks listed
below on PRs targeting `v2`:

- Before pushing, run `bun run format` and the two bounded PR checks in order
  (`--only` selects one check at a time):
  ```sh
  nice -n 19 bun run pr:check --base v2 --description <file> --only description
  nice -n 19 bun run pr:check --base v2 --description <file> --only release-notes
  ```
  Leave the unbounded static `bun run check` to `fork-ci/check`.
- Local, targeted: `bun run format`, `bun run tests:check`, `bun run features:check`,
  `node scripts/check-docs.ts`, `node scripts/check-apps-pins.ts`, and a single
  `bun run test <path>`.
- Native Go tests: `go vet ./...` and `go test -race -count=1 ./...` in
  `apps/hosted/self-host/native`.
- Named E2E scenarios: `bun run e2e:self-host --test-name '<scenario>'` or
  `bun run e2e:local --test-name '<scenario>'` for a scenario in `e2e/tests/*.spec.ts`.
  `--test-name` matches scenario titles only; `--file <spec file>` runs every scenario of one file.
  Before `bun run e2e:prepare` or any E2E command, put the Node major in
  [`.node-version`](.node-version) first on `PATH`. On shuvdev, for example,
  `export PATH="$HOME/.vite-plus/js_runtime/node/24.20.0/bin:$PATH"`.
  `bun run collector:build` (called by `bun run e2e:prepare`) automatically wraps
  `cargo build` with `shuvdev-cargo-gate` when it is on `PATH` (leaving
  `cargo fetch` outside the gate; disable with `EXECUTOR_CARGO_GATE=0`, or
  override with `EXECUTOR_CARGO_GATE=<wrapper>`; see
  `packages/telemetry/scripts/cargo-gate.ts`). To prebuild the collector
  separately under an outer gate without nesting across `bun run`, run
  `shuvdev-cargo-gate --wait 1800 --timeout 900 -- env EXECUTOR_CARGO_GATE=0 bun run collector:build`
  followed by `bun run e2e:prepare --skip collector:build`.
- Pull requests: `fork-ci/check` runs `bun run check` and the self-contained E2E
  suites, `fork-ci/native` runs the Go tests, `fork-ci/local-journeys` runs every
  journey on the `local-api` surface, `fork-ci/security-e2e` runs the
  fork's self-host and local security scenarios, and `fork-ci/cloud-security-e2e`
  runs the managed Cloud security scenarios in parallel. Rely on those jobs
  instead of a local full suite.
- A journey recording shows the version in `packages/apps/package.json` as `<apps-version>`,
  so a bump of the `apps` version alone changes no recording; any other version is recorded
  as it is. A build made before the bump still reports its old version, which fails the
  recording: run `bun run journeys:build` first.
- A change to what an app build declares changes the Local API recordings. Run
  `bun run journeys:build` first, so they are not recorded against a stale build, then
  `bun run journeys <files> --journey <ids> --update`, and review every changed line.

## Heavy commands go to boat.dev (upstream only)

- On a host that other agents share, run every suite, browser run or build that takes more than a minute or a few cores with `bun run remote -- <command>`: `bun run check`, `bun run test`, `bun run journeys:build`/`journeys`, `bun run test:hosted`, `bun run typecheck`, image builds. Quick single-file runs may stay local, under `nice -n 10`; on a machine that allows no network namespace they run with a network (see No network).
- It sends exactly `HEAD` (a `git archive`, rebuilt there as the same commit) to a fresh machine, runs the command with no network but loopback and its own containers, streams its output and exits with its status. `--patch` also sends uncommitted changes; `--back <path>` copies a path in the checkout back; `--out <dir>` copies `$REMOTE_OUT` back (evidence that must live outside a work tree); `--shards N` splits over N machines (`{shard}`/`{shards}` in the command), `--size xlarge` for 16 cores. Any run with a Cloud journey in it needs `--size xlarge`: the journeys' memory check plans Cloud at about 11 GB, what it holds by the end of a whole suite, however short the run, so the default 16 GB machine is refused at any worker count; Local and self-host files fit there. A whole suite on one Cloud instance can hold about 220 Cloud journeys (116 today): under the local runtime each new organization leaves about 23 MB in Cloud's app-data worker, which dies at its memory limit after about 260 to 280 of them, and the gate reports a worker that dies as the product failing.
- Machines delete themselves at the end and stop on their own 10 minutes after the runner dies (`--max-minutes`, default 120, is the hard limit). `bun run remote status` lists them. A run's runner keeps its machine up; once the runner dies the machine stops by itself within 10 minutes, and only then is it anyone's to sweep: `bun run remote gc` deletes this repository's stopped machines and never one that is up, whatever state the provider reports (a machine whose job runs over a connection reads `idle`), and prints what it deleted and what it left. Stop a run of yours by its process; to delete a machine you started that is still up, `bun run remote delete <machine id>`, which refuses a machine started from another checkout (each name carries its checkout, `xn-run-<checkout>-<time>-<suffix>`). `bun run remote base` rebuilds the prepared base after a change to Node, bun, Playwright, Rust or the Dockerfiles' images.
- Nothing secret is sent: a secret-like name (`.env*`, `*.pem`, `*.key`, `id_*`, token files), any `.local/` or `.reference/`, or anything outside the commit and patch refuses the run. Never work around a refusal by renaming or archiving a file; a committed non-secret file is pinned by blob hash in `scripts/remote.ts`.
- `--allow-network` gives the command the network. It is for diagnosis only, and a result from it is not a no-network verdict (the suite runners still enter their own namespace there; `LAB_ALLOW_NETWORK=1` keeps the network, outside CI only).

## Public `v2` export mirror

- Public `UsefulSoftwareCo/executor` branch `v2` is overwritten from `executor-next` `main` on export. Never merge, push to, or open PRs directly against that upstream branch. The fork is `shuv1337/executor`, with its own `v2` as the baseline. Never add an upstream remote; fetch upstream by URL for an approved sync.
- To land an external contributor's `v2` PR so GitHub marks it merged: port it into a draft `executor-next` PR with a commit body line `Public-PR: UsefulSoftwareCo/executor#<number> <full head sha>`. Keep the SHA current if the contributor pushes updates.

## PRs, releases & workflow

- **Before pushing:** for the fork, follow the bounded PR checks in [Fork checks and tests](#fork-checks-and-tests). Upstream, run `bun run format` and `bun run pr:check` (`--description <file>` before opening the PR).
- **Every PR description** requires one fenced ` ```e2e ` block listing `e2e/tests/*.spec.ts` files for callers of changed code, `none` (docs/notes/skills only), `all: <reason>` (harness/toolchain/lockfile/workflows only), or `skip` (lower stack layers only). Ready PRs touching files outside `e2e/narrowing.ts` run the full suite.
- **Stacks:** land stacks only via `gh stack merge <top PR> --yes --squash` after checking all layers are in one stack on `main`. Never bypass the `main` ruleset (`--admin`, API bypass). Never run CI checks on macOS runners.
- **Release notes:** for changes users of Cloud, the CLI, desktop, or self-host would notice, add `Release-note: Feature|Improvement|Fix: <plain sentence>` in a commit message body (PR titles are never published; see [RELEASING.md](RELEASING.md#release-notes)). A note goes to every product its change reaches; `node scripts/releases/release-notes.ts --check <base>` prints who and the note's hash, where `<base>` is the branch the pull request merges into (`origin/main`, or the branch below it in a stack): it reads the commits in `<base>..HEAD`, and an entry with that hash in `scripts/releases/note-audiences.ts` changes it.
- **`apps` versions:** a change to what the `apps` package ships needs a higher version in `packages/apps/package.json`, `bun install`, and `bun run apps:record`, committed together; a recorded version's content never changes ([private registry publication](apps/hosted/self-host/README.md#fork-sdk-publication-to-a-private-registry)).
- **Generated / patched files:** never edit `node_modules` directly (use `bun patch <pkg>`). Never read/edit `packages/apps/protocols/*.json` directly (run `bun run apps:protocols` / `--write`).
- **Cloud Worker size:** `bun run check` builds the Cloud Workers as a deploy does and fails when one is over its budget in `apps/hosted/cloud/src/infrastructure/worker-build.ts`, or grew past the size recorded for it in `apps/hosted/cloud/worker-sizes.json` by more than `growthLimit` (`apps/hosted/cloud/scripts/worker-sizes.ts`). To allow growth, record it with its reason in the same change: `bun run hosted:cloud:worker-sizes --record <worker> "<why it is worth the cold-start time>"`. Never raise budgets to fit a change.
- **Documentation:** every `bun run` script, `bun run ci` tool, repository path and link that `AGENTS.md`, the top-level documents, `notes/`, `.agents/` and the READMEs of `journeys/`, `lab/`, `policy/`, `ci/`, `surface/` and `scripts/` name must exist (`scripts/check-docs.ts`). Write numbers that change (counts of journeys, behaviors) only as a pointer to the generated file that holds them.

## Enforcement map

| Rule                                                | Enforcer                                                        |
| --------------------------------------------------- | --------------------------------------------------------------- |
| Format, lint, `executor/*` Oxlint rules             | `bun run check` (`.oxlintrc.jsonc`, `scripts/oxlint-plugin.ts`) |
| Types & Effect diagnostics                          | `bun run typecheck` (`tsc-rs`)                                  |
| E2E import boundary                                 | `e2e/check-boundary.ts`                                         |
| Dependency patches & exact versions                 | `bun run patches:check`, `bun run versions:check`               |
| `bun.lock` & `packages/apps` version bump           | `bun run pr:check`, `bun run lockfile:check`                    |
| Host protocols, telemetry, API errors               | `bun run check` (`scripts/check.ts`)                            |
| PR `e2e` block, stack `skip`, `Release-note:` lines | `bun run pr:check` (`e2e/ci-selection.ts`)                      |
| Cloud Worker upload size budgets                    | `bun run hosted:cloud:worker-sizes`                             |
| Docs/marketing broken links                         | `bun run site:links`                                            |
| GitHub Actions workflow syntax                      | `actionlint`                                                    |

## Workspace lifecycle

The canonical fork checkout is `~/repos/executor` on shuvdev (`/Users/shuv/repos/executor-v2` on macOS), on `v2`.
Keep it clean and synchronized with `origin/v2`. The upstream `main` branch
and `executor-next` preview layout are not this fork's workspace baseline.

Before work, run `bun run workspace:check` in the canonical checkout. The check
fetches origin and reports the branch, dirty files, and divergence. It never
stashes, resets, switches branches, or changes worktree files. Resolve any
reported work before starting another task; never discard it to pass the check.

Each implementation task or agent gets its own short-lived linked Git worktree and named
branch, created from current origin/v2. Run `bun run workspace:check --task` there
before editing. The checker recognizes linked worktrees through Git metadata,
not a required directory name. The default check (also `--main`, its legacy flag)
requires the primary checkout on `v2`; `--task` requires a named non-`v2` branch
containing current `origin/v2`. Both modes reject dirty files. Use that worktree for the whole task; do not mix another agent's
edits into it. Give task previews separate ports and scratch data.

Commit coherent pieces of authorized task work before starting a different task.
Unfinished work stays on a named branch with an explicit owner and status.
A task handoff must name its checkout, branch, commit or PR, checks, and remaining
uncommitted files. Do not leave work only in a dirty shared preview.

A merge is complete only after verifying the remote result and fast-forwarding
the clean canonical checkout to it. Run `bun run workspace:check` again. If the
preview has local edits, preserve and identify them; report the sync as blocked
instead of resetting or calling the preview current. Keep active task worktrees
unchanged until their owners reconcile with the merged v2.

Develop locally and keep secrets in 1Password. Publishing, merging, deployment,
and deferred features still require the user's authorization. This workflow
permits local commits for an authorized implementation task; it does not grant
blanket merge or deployment permission.
