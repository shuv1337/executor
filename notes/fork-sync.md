# Fork sync preflight

From an Executor worktree whose `origin` fetch and push URLs both point to
`github.com/shuv1337/executor`, refresh the fork base and run the preflight:

```sh
git fetch origin v2
bun run fork:sync-preflight
bun run fork:sync-preflight --ref refs/heads/v2 --out /path/to/report
bun run fork:sync-preflight --theirs <local-commit-sha> --out /path/to/report
```

The dry run compares `origin/v2` with the upstream commit fetched by URL into
`FETCH_HEAD`. `--theirs` uses a commit already available locally and skips the fetch.
It leaves the index and working files alone. By default, reports go to
`~/.cache/agent-ws/upstream-sync-plans/executor-YYYYMMDD/` (Pacific date).
Use a fresh `--out` for each run you want to keep; `report.json` and `report.md`
list the current run's patches.

The sync lead uses **light** for fewer than 40 manual decisions and no
security-tagged paths; otherwise use **heavy** and have security reviewers
inspect the tagged paths and migrations. Substantive hunks and structural
conflicts count toward manual decisions. Each linked patch compares the two
choices for the remaining hunks in one file after taking ours for the
comment-only ones. Inspect structural conflicts (such as modify/delete) manually.
Use `bun run apps:protocols` for generated protocol conflicts, which are named
in the report and skipped by the classifier.
Run the named scenarios in the report on their scheduled targets in
`e2e/test-plan.ts` or their dedicated suite; retain any explicit skips there.
Also review new upstream scenarios that touch the affected boundaries.

An exit status of 1 means the report has migration or toolchain blockers.
Compare the journals with the deployed version and preserve the numbering in
[Fork migration numbering](fork-migration-numbering.md). For patch changes, run
`bun run patches:check` after installing dependencies on the resolved merge.
Use the SDK publish flag to plan a private registry publish; review any new
environment settings before enabling them.

During a real merge in the sync worktree, before committing it, run
`bun run fork:sync-preflight --apply-comment-only` to keep ours in hunks that
differ only by ordinary full-line comments or blank lines in JavaScript,
TypeScript, JSX, TSX, or YAML. The classifier checks both sides for valid,
equivalent parsed content. Review the staged diff and remaining conflicts after
it runs. The command stages a file only after it removes its last conflict marker.

## Contract 2 sync at 7bfef1b16

Decision 51ea145b enables the Contract 2 Apps host. Existing Apps v2 builds
need the scheduled rebuild and backup procedure before deployment. The
Cloud v1 forwarding, browser handoff and publishing carve-outs in
[issue #194](https://github.com/shuv1337/executor/issues/194) still apply.

The upstream per-member webhook fan-out is deferred. A public HTTP
request lacks the verified invocation required to obtain a member's
account, even when the app verifies a webhook signature.

Contract 2 uses an invocation allowance in place of the previous app
copy's lifetime subrequest allowance. The superseded lifetime cutoff
fixtures leave with that runtime. The upstream cross-invocation allowance
test covers the replacement.

Keep both parents of the sync commit when landing it. If GitHub adds a
merge commit, carry the sync's release-note trailer into that commit
because published release notes read first-parent history.
