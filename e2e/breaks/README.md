# Fork break proofs

Start with a passing unmodified check. Choose one patch by its filename stem.

```sh
bun run fork:breaks --list
bun run fork:breaks --check
bun run fork:breaks hook-run
bun run fork:breaks selfHostAdmission
```

`--list` shows the name, runner, exact test title or scenario key, and expected
assertion message or matcher line. `--check` checks the [mapping](../../scripts/fork/break-targets.ts)
against both patch directories, validates the Apps Host sidecars and checks each
patch with Git. Neither option runs tests. A proof takes exactly one name.
Use `bun run tests:break` for tests registered with the test policy.

## Offline inputs

Use Node 24 and Bun 1.4 with the workspace installed and the frozen install
cached. Proofs require loopback isolation. Each proof uses a disposable copy
under `~/.cache/agent-ws`, including current working files and non-ignored
untracked files. The Go checks copy only their module sources and need a local
Go toolchain and module cache. No patch is applied in your checkout.
The runner passes through `GOPATH`, `GOMODCACHE`, `GOCACHE`, `XDG_CACHE_HOME`,
`BUN_INSTALL_CACHE_DIR` and `PLAYWRIGHT_BROWSERS_PATH` for relocated caches.

- Apps Host tests run directly from source in the copy.
- Local and self-host scenarios need Playwright Chromium and current
  [E2E preparation outputs](../README.md) in this checkout.
  Prepare the outputs separately with `bun run e2e:prepare`. Its
  `collector:build` step automatically wraps `cargo build` with
  `shuvdev-cargo-gate` when present on `PATH` (leaving `cargo fetch` outside the
  gate; set `EXECUTOR_CARGO_GATE=0` to disable, or
  `EXECUTOR_CARGO_GATE=<wrapper>` to override). To prebuild the collector
  outside `e2e:prepare` under an outer gate without nesting across `bun run`,
  pair
  `shuvdev-cargo-gate --wait 1800 --timeout 900 -- env EXECUTOR_CARGO_GATE=0 bun run collector:build`
  with `bun run e2e:prepare --skip collector:build`. The
  runner stages the selected dashboard, SDK build, local registry fixtures,
  vendor files and telemetry artifacts, and rebuilds the workerd host bundle
  from the patched copy so a patch to SDK runtime code reaches the server.
- Native scenarios need the prepared SDK build, registry fixtures, self-host
  dashboard and collector, plus Go and the pinned workerd archive directory in
  `EXECUTOR_WORKERD_ARCHIVES`. The runner rebuilds the runtime and Go server
  inside the patched copy and checks and stages the collector.

## Checking the verdict

The named test must fail at its mapped assertion. Vitest JSON identifies the
file, test and failure. Managed E2E also requires matching scenario evidence.
Go checks use the named test's JSON events and diagnostic. Scratch data is
removed on success and failure. On SIGINT or SIGTERM the runner signals the
isolated process group and waits for the watcher to close before removing the
copy. A cancelled run cannot count as proof.

When changing the runner, check that a bare command, `--all`, an unknown name
and multiple names all fail before execution. Exercise the evidence checks with
a passing report, missing evidence, a setup error, a timeout, a different test,
an extra execution and a different assertion in the same test. Each must fail.
For a live negative control in a disposable checkout, point `hook-run` at the
`hook-refusal` assertion. Both use the same test, so only the assertion check
can reject the mismatch.

## E2E and native expectations

| Patch                           | Check                                                     | Expected failure                                                          |
| ------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------- |
| `selfHostAdmission`             | `Self-host requires the setup token`                      | Missing token creates an owner instead of returning 403.                  |
| `selfHostSsoDomainChange`       | `Self-host SSO enforces exact domains`                    | A linked member signs in after their domain is removed.                   |
| `selfHostRegistrationRetention` | `Self-host bounds OAuth registration`                     | The abandoned client still resolves instead of returning 404.             |
| `selfHostDeviceRegistration`    | `Self-host bounds OAuth registration`                     | A device client with no redirects receives 400 instead of 201.            |
| `selfHostNativeAppLimits`       | `Native self-host separates each app`                     | The second app receives 429 on its first call.                            |
| `workerAuthorization`           | `Native self-host separates each app`                     | The old bearer passes the worker's HTTP authentication check.             |
| `workerCredentials`             | `TestWorkerCredentials`                                   | Two bindings share a bearer.                                              |
| `listenerBounds`                | `TestPublicListenerBounds`                                | The listener has no explicit keep-alive timeout.                          |
| `stalledGitPack`                | `TestStalledGitPackTimesOut`                              | A stalled upload lasts 30 virtual minutes instead of two.                 |
| `selfHostAccountPins`           | `on self-host, an account linked only to new-format apps` | The scoped connection loses checks and identity for its selected account. |
| `selfHostAccountLinkPins`       | `on self-host, an account linked only to new-format apps` | Linking an unpinned account contacts the provider before refusing access. |
| `selfHostAppAccountLinkPins`    | `on self-host, an account linked only to new-format apps` | Sharing an unpinned personal account through MCP contacts the provider.   |
| `selfHostHookPass`              | `on self-host, an account linked only to new-format apps` | A blocked hook's invented identity replaces the provider's refusal.       |
| `selfHostShortSecret`           | `on self-host, an account linked only to new-format apps` | A three-character secret appears in the account's display name.           |
| `selfHostPlainIdentity`         | `on self-host, an account linked only to new-format apps` | A plain tenant ID is redacted from the verified identity.                 |
| `selfHostPlainPreflight`        | `on self-host, an account linked only to new-format apps` | New and saved account link warnings expose the provider’s error text.     |
| `patCliOrganization`            | `PAT CLI with --organization describes, calls`            | The CLI stops sending the named organization, so describe gets HTTP 403.  |
| `localAccountHealth`            | `on local, an account whose provider's check fails`       | The SDK account API loses the linked slot's checkability.                 |
| `workerRetirementApp`           | `at most the configured number of app Workers stay`       | A capacity retirement names the Worker instead of its app id.             |

The hosted `hosted-browser-telemetry.requires-session` policy break also makes
the first scenario accept an anonymous report instead of returning 401.
