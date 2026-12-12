# Self-host hardening breaks

Apply one patch with `git apply e2e/breaks/<name>.patch`, run its check, and reverse
it with `git apply -R` before the next check. The unmodified checks must pass.
For the two native scenarios, rebuild the workerd runtime and stage the collector
as in [the native fixture instructions](../README.md) after applying or reversing a patch.

| Patch                           | Check                                                     | Expected failure                                                                 |
| ------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `selfHostAdmission`             | `Self-host requires the setup token`                      | Missing token creates an owner instead of returning 403.                         |
| `selfHostSsoDomainChange`       | `Self-host SSO enforces exact domains`                    | A linked member signs in after their domain is removed.                          |
| `selfHostRegistrationRetention` | `Self-host bounds OAuth registration`                     | The abandoned client still resolves instead of returning 404.                    |
| `selfHostDeviceRegistration`    | `Self-host bounds OAuth registration`                     | A device client with no redirects receives 400 instead of 201.                   |
| `selfHostNativeAppLimits`       | `Native self-host separates each app`                     | The second app receives 429 on its first call.                                   |
| `workerAuthorization`           | `Native self-host separates each app`                     | The old bearer passes the worker's HTTP authentication check.                    |
| `workerCredentials`             | `TestWorkerCredentials`                                   | Two bindings share a bearer.                                                     |
| `listenerBounds`                | `TestPublicListenerBounds`                                | The listener has no explicit keep-alive timeout.                                 |
| `stalledGitPack`                | `TestStalledGitPackTimesOut`                              | A stalled upload lasts 30 virtual minutes instead of two.                        |
| `selfHostAccountPins`           | `on self-host, an account linked only to new-format apps` | The scoped connection reads the other personal account instead of receiving 403. |
| `selfHostAccountLinkPins`       | `on self-host, an account linked only to new-format apps` | Linking an unpinned account contacts the provider before refusing access.        |
| `selfHostAppAccountLinkPins`    | `on self-host, an account linked only to new-format apps` | Sharing an unpinned personal account through MCP contacts the provider.          |
| `selfHostHookPass`              | `on self-host, an account linked only to new-format apps` | A blocked hook's invented identity replaces the provider's refusal.              |
| `selfHostShortSecret`           | `on self-host, an account linked only to new-format apps` | A three-character secret appears in the account's display name.                  |
| `selfHostPlainIdentity`         | `on self-host, an account linked only to new-format apps` | A plain tenant ID is redacted from the verified identity.                        |
| `selfHostPlainPreflight`        | `on self-host, an account linked only to new-format apps` | New and saved account link warnings mask the plain tenant ID.                    |
| `localAccountHealth`            | `on local, an account whose provider's check fails`       | The SDK account API loses the linked slot's checkability.                        |

Run the first four with `bun run e2e:self-host --test-name '<check>' --workers 1`,
the native scenarios with `bunx vitest run --config e2e/self-host-native.config.ts --maxWorkers 1 --testNamePattern '<check>'`,
and the Go checks with `go test -C apps/hosted/self-host/native -count=1 -run '<check>' .`.
The hosted `hosted-browser-telemetry.requires-session` break also makes the first
scenario accept an anonymous report instead of returning 401.

Run the account checks by title with `bun run e2e:self-host` or `bun run e2e:local`,
passing `--test-name '<check>' --workers 1`.
