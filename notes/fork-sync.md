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
