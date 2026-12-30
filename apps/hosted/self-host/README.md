# Self-host Executor

Run Executor in one Docker container. It includes the dashboard, API, MCP server,
PGlite database, and isolated app runtime. You do not need a separate database,
Node, or Bun on the host.

## MCP approvals and restarts

A caller's MCP entry stays in memory while it owns a program, including a batch
waiting for several approvals. After its last program ends, it expires after
30 idle minutes (`EXECUTOR_MCP_SESSION_IDLE_MS`, a positive integer in milliseconds).
The existing 256-entry admission limit still applies; parked programs are not
evicted to make room for another caller.

Protocol sessions and minimal interaction records use the same bounded stores
as Cloud: 64 protocol sessions per caller, retained for seven days, and 256
interaction records, retained for one day after their deadlines. Pruning is lazy
on access. Records are partitioned by the verified caller and elicitation mode;
they contain no tool arguments or answers and grant no access.

The packaged host uses its existing product actor's persistent KV. Source/Bun
self-host uses `mcp.sqlite` in `EXECUTOR_DATA_DIR`; include this file in offline
backups alongside the product database. Creation is additive and repeat-safe:
there is no product schema migration, backfill, or change to existing journals.
An older server ignores this metadata, so rolling back does not change its
ability to serve existing product data.

**Programs themselves are not durable.** A crash or deployment still loses a
parked program. The same protocol session can reach `resume` afterward, which
reports `lost` when an issue record survived without an end. A missing record
still reports `not-found`; neither answer proves that earlier calls did not run.
Check state with safe reads and never replay an entire batch automatically.

## Run the published beta

The beta image is `ghcr.io/usefulsoftwareco/executor-selfhost:beta`, for Linux
amd64 and arm64. The `latest` tag still belongs to Executor v1. Use a new data
volume for v2; this is not an in-place v1 data migration.

No environment variables are required locally. Executor generates and saves its
session and encryption keys in the persistent volume on first boot.

```sh
docker pull ghcr.io/usefulsoftwareco/executor-selfhost:beta
docker run --detach --name executor-v2 --init --restart unless-stopped --stop-timeout 30 \
  --publish 127.0.0.1:4400:4400 \
  --volume executor-v2-data:/app/data \
  ghcr.io/usefulsoftwareco/executor-selfhost:beta
```

Docker's default 10-second stop timeout is shorter than the host's request drain
plus child process grace periods; keep `--stop-timeout 30` when recreating the container.

Open `http://localhost:4400` and create the first administrator. The container
includes the dashboard, API, MCP server, database, and app runtime. For a pinned
release, use a published version such as `2.0.0-beta.N` instead of the moving
`beta` tag. The `beta` tag moves only once a release is public, so it always
exists; a version tag exists once its GitHub release is published.
Before updating, stop the container and back up its volume. Pull the new image,
remove only the stopped container, and repeat the run command with the same
volume and secrets.

## Build from source

Install Docker with Docker Compose and Git, then get the public v2 source:

```sh
git clone --depth 1 --branch v2 https://github.com/UsefulSoftwareCo/executor.git executor-v2
cd executor-v2
```

Before starting or replacing a source-built host, verify that its advertised SDK
is available from the app builder's registry. Install the checkout's pinned Node
and Bun, then run this gate from the repository root:

```sh
bun install --frozen-lockfile
bun run apps:build
EXECUTOR_NPM_REGISTRY=https://registry.npmjs.org node scripts/releases/apps-self-host.ts
```

Set `EXECUTOR_NPM_REGISTRY` to the **same URL the deployed builder uses**.
Run the gate where that URL resolves, for example inside the Docker network for
a private registry. The builder must have anonymous read access. The gate checks
the staged version against the host version, `runtime.json` and the framework
reference. It downloads the listed tarball, verifies registry integrity and
compares every packaged file with this build. Missing versions, unavailable
archives and different content stop deployment. It never publishes by default.
The tarball and every redirect hop must stay on the registry's own origin, and
the gate follows only the redirects the builder follows (301, 302, 303, 307 and
308). A Verdaccio behind a proxy that advertises another host in `dist.tarball`
fails this check; set its public URL (`url_prefix`) to the origin in
`EXECUTOR_NPM_REGISTRY`.
Do not continue after a failed gate. A healthy `/health` is not an SDK gate.

After the gate passes, start the local installation:

```sh
EXECUTOR_BUILD_VERSION="$(git rev-parse HEAD)" docker compose -f apps/hosted/self-host/compose.yaml up --build --detach
```

### Fork SDK publication to a private registry

Fork versions use `0.0.x-beta.N.shuv.M`. They are forbidden on public npm.
The publish policy requires `EXECUTOR_NPM_REGISTRY` and npm's destination
(`--registry`, or `publishConfig.registry`) to name the same explicitly
configured private registry. The `beta` tag remains required. Public upstream
versions retain the existing `0.0.x-beta.N` policy.

Build the exact host commit, not a newer checkout. Keep its compiled `dist`
unchanged. Publish it with the reviewed release tool and existing publisher
credentials, then run the read-only gate again:

```sh
export EXECUTOR_NPM_REGISTRY=http://executor-registry:4873
# NPM_CONFIG_USERCONFIG points to the existing private publisher npmrc.
node scripts/releases/apps-self-host.ts --package /path/to/exact-host-dist --publish
node scripts/releases/apps-self-host.ts --package /path/to/exact-host-dist
```

`--package` supports historical host artifacts and therefore does not compare
their version with the release tool's own checkout. Verify the host commit and
`framework.release` version/reference digest separately when using it.

Publication applies the current guard explicitly before packing. It publishes
the unchanged tarball, so old compiled packages need no edited lifecycle hook.
**npm does not run `prepublishOnly` when publishing a tarball**; the release tool
runs the reviewed guard against that package first. This is the supported
historical-publication path, not an `--ignore-scripts` escape hatch.
For newly built packages, direct `npm publish ./packages/apps/dist --registry
"$EXECUTOR_NPM_REGISTRY" --tag beta` also runs the packaged guard.

Only a registry 404 permits publication. Existing versions are compared, never
replaced or removed; the `beta` tag may advance. After a failed or interrupted
publish, inspect the registry before retrying. Never change credentials or registry
configuration to force a publish. Do not expose a private registry publicly.
For network-only Verdaccio installs, use its documented Docker network and the
existing publisher npmrc. A typical invocation uses a disposable Node container
on that network with the checkout, compiled artifact and npmrc mounted read-only.
No Executor restart is needed to add a missing SDK version.

The fork's `apps` 2 build follows the same rule as `2.0.0-next.N.shuv.M` under
the `next` tag only, staged at publish time so the checkout keeps upstream's
version. Its guard and recipe are in
[packages/apps-next/scripts/README.md](../../../packages/apps-next/scripts/README.md#fork-builds-on-a-private-registry).

The build requires `EXECUTOR_BUILD_VERSION`, which names the build in telemetry.
The command above sets it to the checked-out commit.

Optional overrides are `BETTER_AUTH_URL` (exact public origin),
`BETTER_AUTH_SECRET` (at least 32 characters), and `EXECUTOR_ENCRYPTION_KEY`
(exactly 64 hexadecimal characters). Explicit keys stay in your secret manager;
the server saves only keys it generates. Keep the original values across upgrades.

Open [http://localhost:4400](http://localhost:4400) and complete the first-admin setup.
Enter the token from `setup-token` in the data directory (Docker: `/app/data/setup-token`,
mode `0600`) or supply `EXECUTOR_SETUP_TOKEN` as 64 random hexadecimal characters.
An empty setting uses the file. Any other non-empty format prevents startup.
The token works only while there are no users and no organizations. No new setting
or setup step is required for an existing installation.

Before upgrading with SSO enabled, check `SSO_ALLOWED_DOMAINS`: every new link and
SSO sign-in checks the verified provider email against those exact domains. For
internationalized domains, use the same representation as the provider's email
claim (Unicode or ASCII punycode); comparison lowercases but does not convert. Members
outside the list keep their current sessions and can still sign in by password.
Self-host uses password login by default. Add an app, then connect an account from
the app page. For MCP client setup, open **Connect** in the sidebar and follow the
instructions for your client. MCP uses browser sign-in.

The health endpoint is [http://localhost:4400/health](http://localhost:4400/health).

### Health checks

`/health` answers `200` once the server is ready. The thread that answers it also runs the rest of
the product and commits its storage, syncing each commit to disk before it continues, so on a slow
disk every response, `/health` included, can wait seconds behind one commit. With 30 apps running
schedules on a desktop disk, `/health` took up to 16.5 seconds (99th percentile 12.9 seconds); on a
disk limited to 5 writes a second, up to 34 seconds.

The image's own check allows 30 seconds a probe and marks the container unhealthy after three
failures in a row: a server that stops answering is marked unhealthy within three minutes, and one
that never answers from its first boot after about five. 30 seconds covers every stall measured on
the desktop disk but not the slowest answer on the throttled one, so on a disk that slow a check can
still fail now and then; only three failures in a row count. Give your own probes the same room:

- **Kubernetes.** A probe's `timeoutSeconds` defaults to 1 second, which ordinary commit stalls on a
  slow disk exceed. When a liveness probe fails `failureThreshold` times in a row, the kubelet
  restarts the container; one failed probe does not. Give a readiness probe the liveness probe's
  timeout.

  ```yaml
  startupProbe:
    httpGet: { path: /health, port: 4400 }
    periodSeconds: 10
    timeoutSeconds: 10
    failureThreshold: 18 # about three minutes, whether probes fail at once or time out
  livenessProbe:
    httpGet: { path: /health, port: 4400 }
    periodSeconds: 30
    timeoutSeconds: 30
    failureThreshold: 3
  ```

  Until the server is ready, `/health` answers `503` at once, and one success ends the startup
  probe, so it can wait less than the liveness probe: its 18 attempts take about three minutes
  either way. With these settings a server that stops answering is restarted 90 to 120 seconds
  later, or 60 to 90 seconds once its connections are refused, plus the pod's termination grace
  period.

  On a very slow disk the first start, which creates the database, can outlast that: with the disk
  limited to 5 writes a second it took 61 seconds. On storage slower than that, raise the startup
  probe's `failureThreshold`, for example to 36 for about six minutes.

- **Railway** checks `/health` only while a deployment starts, to decide when to send it traffic,
  and does not probe a running service. Set the path to `/health` and the timeout to 120 seconds.
- **Docker Compose or another supervisor** with its own check: allow 30 seconds a probe and three
  failures, for example `timeout: 30s`, `interval: 30s` and `retries: 3`.

### When the server stops answering

Everything the server does runs on one thread, so app code that never returns, or any other fault
that holds that thread, stops the whole instance from answering. The image's health check only
marks such a container unhealthy; Docker does not restart an unhealthy container.

Once the server is ready, the image's host checks every second whether the server answered and how
its main thread spent that second. It decides the server has stalled when, since its last answer,
the thread was busy in `EXECUTOR_HOST_STALL_SECONDS` of those seconds (60 by default), or sleeping or
stopped in five times as many. A busy second is one in which the thread used at least half a
CPU-second, or proportionally less when the container may use less than one CPU: a quarter of a
CPU-second at half a CPU. Seconds the thread spends waiting on disk count toward neither, so a slow
disk does not trip it; nor does a paused container or a sleeping host, since the check counts only
the seconds it was itself running. `0` turns the check off; the most it accepts is `3600`.

By default the check only logs. Its line starts with `Executor stopped responding:` and gives the
rule, the counts, the CPU the thread used, the thread states it saw and what it would have done; if
the server answers again, a line starting with `Executor answered again` follows. Set
`EXECUTOR_HOST_STALL_RESTART=true` to have it act instead: the host stops the server and exits with
an error, and the container's restart policy starts it again, which took a few seconds in our tests.
Restart is off by default. It needs a restart policy, or the container stays stopped, and a restart
ends every open session, call in progress and paused approval; stored data is kept.

The check cannot tell a long stretch of real work from a server that will never answer: in both, the
thread stays busy without answering. So before turning restart on, run with the default, which only
logs, through a period of normal use and watch for the `Executor stopped responding:` line. If
`Executor answered again` follows it, the server answered after the reported stall. Long-running
work can cause this too; restarting may interrupt it again if it is retried. If normal work needs
longer, raise `EXECUTOR_HOST_STALL_SECONDS` or leave restart off. If no recovery line appears while
the check is still running, it has not observed another answer. If the server remains unresponsive,
restart it to try to restore service. In two earlier loaded test runs, the check reached the default
limit; neither retained log recorded an answer again before the test ended.

Use `--restart unless-stopped` or `always` rather than `--restart on-failure`. `on-failure` restarts
only a container that exits with an error, and the server can exit cleanly without Docker asking it
to stop, for example when something else in the container sends its runtime a stop signal; the
container then stays stopped.

### Runtime packaging

The Docker build produces a standalone server bundle. It prepares the trusted
Worker host and framework once; authored apps still compile inside workerd.
The image retains PGlite, one native workerd binary, the dashboard, a small native host for Git, keys, locks, and HTTP, and the
telemetry collector. Executor, authored apps and workflows share one workerd executable. The
collector is `executor-collector` (`packages/telemetry/collector`), a separate Rust process the
native host supervises on a private Unix socket; it shares the container's CPU, memory and disk with
the product. Its `collector` build stage builds it from the crate with the toolchain the crate pins,
and its notices are under `/usr/share/doc/executor-collector/`. The image does not serve the
trace viewer: the collector has no address a browser can reach. Neither Bun, Node nor Rust ships in
the runtime image. Build tools and the workspace dependency tree stay in the build stages.

The image runs Executor's build of workerd from
[UsefulSoftwareCo/workerd](https://github.com/UsefulSoftwareCo/workerd), pinned by
release and SHA-256 in `workerd.json`; packaging downloads it and fails on any other
digest. It adds idle-isolate and memory-pressure garbage collection and TCMalloc
memory release, set by `memory` in the generated `workerd.capnp`. Cloud and local development keep
upstream workerd.

The runtime uses Debian 12 distroless with Git's native commands and HTTP backend,
their shared libraries, and the small set of tools used to prepare data volumes.
Perl, package managers, Git's optional scripts, and their dependencies stay in a
separate build stage. `/usr/share/runtime-system-packages.txt` records the copied
system package versions; their license notices remain under `/usr/share`.

Effect composes product services inside workerd. The native host forwards public
HTTP to a private Worker socket and compresses text responses with brotli or gzip,
as each client accepts. Event streams stay unencoded, and a reverse proxy in front
sees encoded responses and does not compress them again. Outbound requests use the shared URL policy and
workerd's network services, which check resolved destinations before connecting.
HTTP Host and TLS server names are retained. Protocol adapters check each redirect.

`/app/runtime-packages.txt` lists bundled and external dependencies. License
notices and server source maps ship with the image. `/app/runtime-size.json`
reports each component's uncompressed bytes. Packaging fails above a 600 MiB
runtime payload or if an asset link escapes the package. This payload budget
excludes system layers; it is not the compressed download size. Image layer measurements also include the system files and native host.

The **Executor releases** workflow can verify a branch with its `channel`
input set to `build`. Publishing requires an explicit release dispatch.
Release verification (`bun run ci verify`, see `RELEASING.md`) checks that the published image
answers `/health`.

## Team app registry

This source build includes an organization-only registry in the same database as
your apps. Owners and administrators can open an app's **Publish** dialog to share
its saved Git revision. Set `package.json`'s name to `@organization-slug.executor.community/app-name`
first; the dialog shows the required handle when a name needs repair.

Signed-in organization members can discover publications in **Add app** and read
their selected source. Creating an independent copy requires app-management
permission. Other organizations and anonymous visitors cannot list or download
these publications. The public `/api/registry/*` routes are not enabled on self-host.

Publishing shares only the selected files, not connected accounts, app data or
Git history. Later edits remain private until republished. Unpublishing removes
discovery and source access; already installed copies remain independent.

Fresh hosts create registry tables on first startup. Upgrading registry 1.0.0 to
2.0.0 moves listings from saved package names to owner/label pairs, then removes
the old registry tables. Conflicting labels for the same owner reject the upgrade;
repair the conflict before retrying. Product schema changes commit together, so
a rejected registry upgrade leaves the SDK and registry at their prior versions.
There is no publishing environment-variable switch. Self-host uses its
own registry rather than `EXECUTOR_REGISTRY_URL`; Cloud retains its public registry.

## Railway

Create an image service from `ghcr.io/usefulsoftwareco/executor-selfhost:beta`,
attach a new volume at `/app/data`, and generate a public domain routed to port
`8080` (Railway injects `PORT=8080`; use your own value if you override it).
Set the healthcheck path to `/health` with a 120-second startup timeout.
Set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30` (or `deploy.drainingSeconds` to `30`)
so Railway gives the host time to drain before SIGKILL; the default is zero.
Deploy, or redeploy if the service already started, so it picks up the new
public domain. Open the domain and create the first administrator.

Executor derives its HTTPS origin from `RAILWAY_PUBLIC_DOMAIN`, generates keys,
and prepares Railway's root-owned mount before dropping to the `executor` user.
No secret variables, external database, custom start command, or
`RAILWAY_RUN_UID` override are needed. Use one replica. For a custom domain,
set `BETTER_AUTH_URL` to its exact HTTPS origin. App web pages still require
wildcard DNS as described below.

## Data and updates

The named `pglite-data` volume stores the database, app source, builds, app data,
and generated `auth-secret.key` and `encryption.key` files under `/app/data`. Keep one server instance per data volume.

The Rust telemetry collector keeps its store in `EXECUTOR_MOTEL_DATA_DIR`, by default
`/app/motel-data` (the setting retains its historical name). The fork Compose configuration
mounts the separate named `motel-data` volume there, retaining traces on replacement.
Standalone image runs need their own separate mount to retain telemetry. Adding a volume
does not copy an existing container's telemetry: preserve and verify those bytes before replacement.
Keep product and telemetry volumes separate; do not remove either during updates.
The collector neither reads nor removes the old nested `motel/` directory. Preserve it
and the exact old image to read pre-cutover history; new Rust traces are separate, not an
import, and cannot be read by Motel. Never reset or restore product data to repair telemetry.

The database records the organization setup created as the instance's root.
An upgrade from an older release records it when the database has exactly one
organization, and leaves it unset otherwise. Releases before the one that added
the record refuse every sign-in once a database holds a second organization, so
do not roll back below it after one exists.

### Telemetry collector limits

Set these environment variables on the `server` container (or in the shell or
`.env` that Compose reads). Changes take effect when the server is recreated.

| Variable                             |   Default | Accepted values     |
| ------------------------------------ | --------: | ------------------- |
| `EXECUTOR_TELEMETRY_MAX_STORE_MB`    |  1024 MiB | 1–1,073,741,824 MiB |
| `EXECUTOR_TELEMETRY_RETENTION_HOURS` | 168 hours | 1–876,000 hours     |

Unset or empty uses the default. Other values must contain only decimal digits
and be in range; an invalid value prevents the server from starting.

On a small VM, start with a shorter window (for example, 24 hours) and a lower
size limit (for example, 256 MiB) if you can afford to lose older traces and logs.
The size limit applies to pages holding retained data. Leave extra disk space
for free pages, the write-ahead log, and bursts above the limit. Lower limits
do not reduce incoming telemetry. Check `executor-host telemetry /api/ingest`.
If write load stays high or `refused.queueFull` keeps increasing across
successive reads, consider reducing [trace sampling](#trace-sampling) as well.

### Persistent server logs

`docker logs` keeps a container's output only as long as the container exists,
so replacing it on an update or rollback loses the history to compare the new
release against. Set `EXECUTOR_LOG_DIR` to a clean absolute directory to also
keep a copy of `executor-host serve` logs on a volume. Other commands, including
`executor-host export`, do not write to this log:

```sh
EXECUTOR_LOG_DIR=/app/data/logs docker compose -f apps/hosted/self-host/compose.yaml up -d
```

Everything the host, the product and app processes and the telemetry collector
log is appended to `server.log` in that directory, and still goes to
`docker logs` unchanged. Before a write would take `server.log` past 20 MiB it
becomes `server.log.1`, older files move up one number, and the oldest past
`server.log.4` is removed, so the directory holds at most 100 MiB: about the last
day of a busy instance. A new container appends to the same file, so the lines
from before and after a replacement read in order. The active log file is
owner-only (mode `0600`). The root entrypoint prepares the directory for
`executor` with mode `0700`. When starting as a non-root user, the server creates
missing directories with mode `0700` and uses an existing directory's ownership
and permissions as-is; the running user must be able to write there.

The directory can be inside the product data volume, as above, or on a volume of
its own. It cannot be the product or telemetry data directory, a directory
holding either, a directory inside the telemetry directory or one of the
product's reserved subdirectories, or a symbolic link. The root entrypoint
also refuses symlinked parents. Outside the product data directory, it accepts
an existing log directory only if `executor` owns it or it is an empty
root-owned mount point.

If the volume fills or fails, the server reports the failure on stderr and keeps
logging to `docker logs`. Bytes dropped because the file queue fell behind are
counted in the next missed-bytes notice the file can accept; if the file stays
unwritable, that notice cannot be persisted. Shutdown waits up to five seconds
for logs to drain. Unset, logs stay in the container only.

### Operator feedback receiver

Set `EXECUTOR_FEEDBACK_WEBHOOK_URL` to send explicit `feedback.submit` submissions
from the API and Executor app to your own HTTP(S) receiver. Optionally set
`EXECUTOR_FEEDBACK_WEBHOOK_SECRET` for an `Authorization: Bearer` header. Keep both
in your host's secret store; credential-bearing webhook URLs are secrets too.
Use HTTPS except for a trusted local receiver. URLs with embedded username/password
credentials are refused; query-string tokens are supported.

The receiver gets a JSON POST containing `message`, `submittedAt` (ISO 8601),
`organization: { id }`, `user: { id, email? }`, `caller` (available authenticated
source/client/app attribution), and `instanceOrigin`. Unlike anonymous analytics,
this intentionally identifies the sender to the instance operator. Never include
credentials in feedback. `title` ("Executor feedback") and `body` (the first 1,500
message characters plus the sender) also support notification webhook services
without a separate adapter. An app's managed API key may identify its owner, not
the outer agent; unavailable agent attribution is not inferred from message text.

Only a 2xx response within 10 seconds returns `accepted`. Redirects, connection
failures, timeouts and rejection return `FeedbackUnavailable`, without disclosing
the receiver URL or response. Delivery is not retried automatically; after an
ambiguous timeout a caller retry may duplicate feedback. `Idempotency-Key` is a
unique per-delivery ID, not a deduplication key across separate caller submissions.

An operator receiver takes precedence over feedback analytics and works even with
`DO_NOT_TRACK=1`, `EXECUTOR_DISABLE_ANALYTICS=1`, or no analytics destination.
Other usage analytics are unchanged. With the URL and the GitHub repository
below unset or empty, existing
analytics feedback behavior is unchanged, including `FeedbackDisabled` when
analytics are unavailable. Submissions are not stored in the product database:
there is no feedback table, so durable retention belongs to the receiver for now.

#### GitHub issues

Set `EXECUTOR_FEEDBACK_GITHUB_REPOSITORY` to `owner/repository` and
`EXECUTOR_FEEDBACK_GITHUB_TOKEN` to a token that may create issues there (a
fine-grained token with read and write access to Issues on that repository alone)
to file each submission as an issue. Its title is the message's first non-blank
line without leading Markdown heading, quote or list markers, up to 120
characters. Its body is the whole message, which GitHub renders as Markdown,
then the sender's email (their user ID when they have none) and client, the
source, organization ID, instance origin and time. Issues identify the sender, so use a private repository.
`EXECUTOR_FEEDBACK_GITHUB_LABELS` is an optional comma-separated list of labels.
`EXECUTOR_FEEDBACK_GITHUB_API_URL` is the API root for GitHub Enterprise Server
(`https://github.example.com/api/v3`); the default is `https://api.github.com`.
A repository with a missing token, or a malformed repository or API URL, is
logged at start and every submission returns `FeedbackUnavailable`.

Issue filing has the same 10-second limit, redirect refusal and precedence over
analytics as the webhook, and does not need one. With both set, the issue is
filed first and the webhook payload gains `issue: { url, number }` and a final
`Issue: <url>` line in `body` (`Issue: not created` when GitHub refused it).
Feedback is then `accepted` when either receiver took it, so a failed
notification does not make a caller file the issue twice; the failed receiver is
logged. `FeedbackUnavailable` means neither did.

### Trace sampling

Recording every span made the telemetry collector the busiest process under load,
so the product samples traces before they reach it. `EXECUTOR_TRACE_SAMPLE_RATE` (0 to 1,
default `0.1`) is the fraction of ordinary traces kept; the decision comes from
the trace ID, so every request of a trace, including the product's requests to
itself through the app process, agrees. A request whose `traceparent` has the
sampled flag is always kept. Whatever the head decision, a trace is kept when
any span fails or a server span answers 5xx, and when it runs for
`EXECUTOR_TRACE_SLOW_MS` (default `1000`) or longer: the product holds an
unsampled trace's ended spans, and the app isolate spans it forwards, in memory
until the trace is decided, and drops them when its last local root ends fast
and successful. Kept-by-tail roots carry `executor.trace.sampled_by` (`error` or
`slow`). Logs and metrics are never sampled. `EXECUTOR_TRACE_SAMPLE_RATE=1`
records everything, as before. The native host passes both variables to the
product with the other `EXECUTOR_*` settings; the app and telemetry collector
processes export no spans of their own.

### Offline database export

The native image stores the active PGlite (PostgreSQL) database in
`/app/data/product`, backed by workerd's SQLite storage. Bun development uses
`/app/data/hosted.pglite`; the native image can retain this directory after
importing it, but it is no longer the active database.

Stop the server before running `executor-host export`. It takes the same
exclusive volume lock as the server and opens the local PGlite database
offline from the mounted product volume. Give it the stopped volume (or a
complete copy from when it was stopped), rather than a SQLite file or a copy
made while the server was running.

For the Compose installation, use the same image and volume as the stopped
server. Create a private `backups` directory writable by the container's
`executor` user (fixed at UID 1000 in the image) before running:

```sh
docker compose -f apps/hosted/self-host/compose.yaml stop server
docker compose -f apps/hosted/self-host/compose.yaml run --rm --no-deps \
  --volume "$PWD/backups:/backups" server executor-host export /backups/product.tar
```

The destination must be a new file. The command writes a PGlite data-directory
tar archive owned by the image's UID 1000 with mode `0600` and refuses to
overwrite an existing archive.
It does not include keys, Git repositories, builds, app data, workflow state, or
telemetry. After the export process exits, you can restart the server with
`docker compose -f apps/hosted/self-host/compose.yaml start server`.

### Verify migration journals on a stopped copy

For an Apps-enabled native self-host rehearsal, use the candidate source checkout
with its locked dependencies installed and Node 24. Run from the repository
root. Give the verifier the **product directory of a complete stopped scratch
copy** of the volume. Mount the copy read-only when possible. You are responsible
for stopping the writer before copying and keeping the copy offline. The verifier
cannot detect a live or incomplete copy and takes no server lock.

```sh
TMPDIR=/private/disk-scratch node scripts/fork/verify-stopped-product.ts \
  --stopped-product /mnt/stopped-copy/product
```

Use a real directory path without symlinks or `..`. Preserve the
`executor-product/` subdirectory with its single 64-hex-digit actor database
(`<id>.sqlite`), workerd's `metadata.sqlite` when present, and all
`-wal` and `-shm` sidecars. The verifier reads only the actor database and
its WAL. An export, the old `hosted.pglite` directory, or a lone database
file is unsuitable. Choose an
existing disk-backed scratch directory outside the product tree (`TMPDIR`
defaults here to your home directory). Allow room for another database and
WAL, plus database growth, temporary WAL and SHM during recovery. Treat that
space as sensitive. The tool copies the main file and any WAL into a private
directory, rebuilds SHM there, checks SQLite integrity and runs PGlite 0.5.8
(PostgreSQL 18) recovery there. Only the disposable copy is opened by SQLite.
The directory is removed before reporting success or mismatch. Check for
leftover `.executor-verify-*` directories after interruption or cleanup failure.

The single JSON receipt covers only `private_hosted_migrations` and
`apps_host_migrations`. Both are read in one read-only transaction. The tool
compares ordered IDs and names to this checkout's declarations, preserving
the intentional gap at Apps ID 3. Each SHA-256 fingerprint also includes
the creation time and row transaction ID to detect rewrites. It does not
audit application data, FumaDB, other journals or rollback compatibility.

| Exit | Interpretation                                                         |
| ---- | ---------------------------------------------------------------------- |
| 0    | Both journals match exactly.                                           |
| 1    | Both journals were read and at least one differs.                      |
| 2    | Supply exactly `--stopped-product <directory>`.                        |
| 3    | Inconclusive. Check the copy, dependencies, scratch space and cleanup. |

Stop the writer gracefully before copying. A forced stop can leave a stale
WAL tail. A nonempty actor WAL must be fully accounted for by SQLite's committed
checkpoint. Even a stale or uncommitted tail can prevent verification.
Never strip a sidecar to get a pass.

For the upgrade through hosted 13 and Apps 30, save the **before** receipt
with the same candidate checkout. The older baseline through hosted 12
and Apps 28 should exit 1 with 12 and 27 rows. A mismatch alone cannot
identify the baseline. After the candidate migrates an isolated volume, stop
it and verify a new copy. Require exit 0 with 13 and 29 rows. Repeat startup
and shutdown and require identical journal fingerprints. For a rollback
rehearsal using the complete pre-upgrade backup and previous image, compare
a new stopped copy to the before receipt. Require the original counts and
fingerprints. A changed WAL presence flag alone does not indicate a change
to the journals.

### Single-instance maintenance and rollout verification

Schedule downtime for a migration on a single-instance self-host. Stop the
server before backing up or migrating its volume, and keep only one instance
using that volume. [Cloud migrations](../../../AGENTS.md#boundaries--architecture)
must keep the app online while the old and new server versions overlap.

Before an upgrade, back up the whole stopped `/app/data` volume,
including key files, Git repositories, builds, app data, and workflow state.
Keep the exact previous image digest as well as the backup. This upgrade changes
the SDK schema to 4.0.17 and registry schema to 2.0.0; the previous binary cannot
start directly on those migrated schemas. To roll back, stop the upgraded server,
restore the complete pre-upgrade backup into a clean volume, and start the exact
previous image with the original origin and secrets. Restoring that snapshot
discards writes made after it; a PostgreSQL export is not a schema rollback.
Back up `/app/motel-data` separately if traces must also survive restoration.
Keep any explicit secret overrides in your secret manager. An existing database
with a missing or invalid saved key will not start; restore the original key
instead of generating a replacement.

For rollout verification, start with `GET /health` and direct provider reads
that do not change provider or Executor state. An authenticated request through
Executor can record audit events or PAT usage even when the provider operation
is read-only. Treat those requests and any create, update, or delete checks as
mutating verification; run them against isolated test data or in an authorized
post-rollout check.

For an authorized OAuth app probe, connect an MCP client to `executor mcp`
and call the intended tool, or use `executor call` with its exact path from
`executor search`. These commands exercise MCP. A successful MCP call or
`executor apps list` does not establish access to the direct REST endpoint
used by `executor apps call`. If it returns `CallCredentialRejected` (HTTP 401),
check the host, organization, credential validity and grant for that endpoint.
The credential may have expired or the OAuth grant may cover only other routes.

If `NotSignedIn` appears before the CLI sends a request, check the selected
host and how you supplied credentials. With `EXECUTOR_ACCESS_TOKEN`, pass
`--organization <id-or-slug>` to `executor apps call`. To use a saved sign-in,
unset `EXECUTOR_ACCESS_TOKEN` and run `executor login --host <origin>` if needed.

To build and start an updated version:

```sh
git pull --ff-only
EXECUTOR_BUILD_VERSION="$(git rev-parse HEAD)" docker compose -f apps/hosted/self-host/compose.yaml up --build --detach
```

To stop the server while retaining its data:

```sh
docker compose -f apps/hosted/self-host/compose.yaml down
```

On SIGTERM or SIGINT the native host stops accepting new requests and gives
in-flight work up to 10 seconds to finish. Open GET event streams and NDJSON
responses end immediately with a clean EOF, even if a finite NDJSON response
has more records; upgraded connections also close immediately. A second signal
ends the request drain without shortening the child processes' grace periods. The
product and apps get 10 seconds together to exit, then the telemetry collector
gets 3 seconds. If a child has to be killed, the host names it in the log and
exits nonzero.
On Linux, terminal Ctrl-C drains the host just like `docker stop`.

## App catalog

Onboarding and **Add app** list Executor's official apps from the published
feed at `https://catalog.executor.sh/index.json`. The server reads the feed's
index whenever the catalog is listed, which is more often than those two pages
open: each dashboard page load lists it once to show app icons, and each catalog
query from an agent lists it again. Reads that overlap share one request. When
the feed sends an `ETag`, as the published feed does, the server asks whether
the index changed since its last read and downloads it again only when it has;
a feed that sends no `ETag` is downloaded and decoded on every read, and so is
the first read after the server restarts. Adding an app fetches that app's source, and the
browser loads app icons from the same host.

To read another copy of the feed, set `EXECUTOR_CATALOG_URL` to its
`index.json`. On an instance without outbound internet access, set
`EXECUTOR_CATALOG_URL=off`: onboarding and Add app then say the catalog is off
and list only the built-in Executor app, and you can still add apps by URL or
build your own. When the feed cannot be reached or read, both pages say so with
a retry, and the built-in Executor app stays listed. An agent's catalog query
fails with the same explanation, as it failed before.

## Update check

The server checks once a day whether a newer Executor release exists, and shows
owners and admins an **Update available** note at the bottom of the sidebar, with
how to update. Members see nothing. It sends one `GET` of
`/-/package/executor/dist-tags` to the npm registry the server already installs
app packages from: `EXECUTOR_NPM_REGISTRY`, by default `https://registry.npmjs.org`.
That request has no query string, cookie or header of its own, and nothing that
identifies this instance, its version, its organizations or its users. The app
runtime that installs app packages sends it, in the image and on the native
server built from source alike, so it reaches the registry exactly as installs
do: a mirror that installs can use, on a private network or over plain HTTP,
works for the check too, and both connect directly, without reading `HTTP_PROXY`
or `HTTPS_PROXY`. It follows no redirect and gives up after 5 seconds. Each attempt is saved with the instance's
data before the request goes out, so it asks at most once a day: a failed or
unanswered request, or a restart, doesn't ask again within the day. If the
attempt can't be saved, the check is off: the server doesn't ask, and logs one
warning that says where it tried to save it, then one line once saving works
again. With `EXECUTOR_NPM_REGISTRY` set it asks only your mirror, never the
public registry. Members' browsers never contact the registry; they ask only
this server. A beta image compares against betas and newer stable releases; a
stable image compares against stable releases only. The server keeps the last
answer it got, with the time of its last check, with the instance's data. When
the registry can't be reached, it keeps showing the newer release from that
answer, since that release still exists, and logs one debug line; startup and
requests never wait for it. Set `EXECUTOR_NO_UPDATE_CHECK=1`
to turn the check off, as for the CLI: the server then makes no request at all.

## Serve other users

The supplied Compose file binds port 4400 to the host's loopback interface.
For remote access, put an HTTPS reverse proxy in front of it and set
`BETTER_AUTH_URL` to the exact public dashboard origin, such as
`https://executor.example.com`. The proxy must pass the original `Host` header
and send `X-Forwarded-Proto: https`, as Caddy, nginx's `proxy_set_header`,
Traefik and Cloudflare Tunnel do. The dashboard compares each browser request's
origin with that scheme and host; without them the dashboard page loads but its
reads fail with "Could not reach the server".

### Rate limits behind a proxy

The public listener allows 10 seconds for headers, 30 minutes to read a request
and 125 seconds between keep-alive requests. It does not impose a deadline on
streaming responses. Git pack POSTs on the app Git routes use a two-minute
read idle timeout instead of the 30-minute deadline and have no 2 GiB body limit.
OAuth client registration allows 64 KiB, 32 redirect URIs of up to 2,048 characters
each and a 256-character name. Successful registrations retire up to 128 unused
anonymous clients older than 30 days or beyond the newest 10,000. Clients with
grants, consents or tokens are retained.

The packaged host assigns each app a separate internal rate-limit bucket for
calls to the instance origin. Worker service credentials are generated on each
host start, shared only with the corresponding worker and reused across supervised
worker restarts. There is no operator-managed worker secret.

Sign-in and the other auth routes are rate-limited per client address. Behind a
proxy every connection comes from the proxy, so by default all users share one
limit, and three failed sign-ins from one person lock everyone out for about
ten seconds. Set `EXECUTOR_TRUSTED_PROXIES` to the addresses your proxies
connect to the container from, separated by commas. The Docker image and the
Compose build read it; running `src/main.ts` from source, as `bun run hosted:dev`
does, does not.

A request from a listed address takes its client from `X-Forwarded-For`, read
from the right past every listed address. Each proxy must append the address it
received the request from, as Caddy, Traefik, Cloudflare and nginx's
`$proxy_add_x_forwarded_for` do. When every listed address is such a proxy and
no client can connect from one, the entry used was written by your proxy, so
what a client puts in the header itself is never used. Requests from any other
address use the connection's address, and with the setting empty nothing
changes. Startup fails on an entry that is neither an address nor a CIDR range.

List each proxy's exact address. A CIDR range is safe only when it holds your
proxies and nothing else. Any machine or container that connects from a listed
address can put any address in `X-Forwarded-For`, directly or through your proxy,
and is limited, and recorded in sessions and audit records, under that address.
So do not list a Docker network's subnet that other containers share, and never
list `0.0.0.0/0` or `::/0`, which trusts every client.

- A proxy on the host, such as Caddy or nginx forwarding to `127.0.0.1:4400`,
  connects from the gateway of the container's Docker network. Find it with
  `docker inspect <container> --format '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}'`;
  under Compose, use `$(docker compose -f apps/hosted/self-host/compose.yaml ps -q server)`
  as the container. It is often `172.17.0.1` for `docker run`, and a different
  address for each Compose network. Publishing the port on loopback, as the
  supplied command and Compose file do, keeps remote clients off it, but every
  process on the host reaches the container from that same gateway address.
  Listing the gateway trusts all of them, so do it only on a host where the
  people who can run processes are ones you trust.
- A proxy in another container on the same Docker network connects from that
  container's address. Give the proxy a fixed address and list only that, or
  put it and Executor on a network of their own.
- Cloudflare Tunnel: list the address `cloudflared` connects from, by the same
  rules. Cloudflare appends each visitor's address to `X-Forwarded-For` and
  `cloudflared` passes it on, so no other setting is needed.

To use a different client-IP assertion header, also set
`EXECUTOR_TRUSTED_PROXY_HEADER`, for example `cf-connecting-ip` or `x-real-ip`.
This override requires nonempty `EXECUTOR_TRUSTED_PROXIES` and accepts exactly
one IP address from a listed TCP peer. An explicit `x-forwarded-for` override
uses the same right-to-left trusted-hop handling as the default. Missing or
malformed assertions fall back to the socket address. The private
`x-executor-client-ip` header is always overwritten and cannot be configured as
the assertion header. Invalid settings refuse startup; an unset header keeps
the upstream `X-Forwarded-For` behavior with `EXECUTOR_TRUSTED_PROXIES` alone.

Localhost derives app UI addresses automatically. For a public installation,
set `EXECUTOR_APP_UI_BASE_URL` to a separate HTTPS base such as
`https://apps.example.com`. Route that base and its wildcard subdomains to the
same server, with a matching TLS certificate.

`EXECUTOR_APP_UI_HOST_FORMAT` chooses the address shape:

- `nested` (default): `<app-slug>.<organization-slug>.apps.example.com`. The
  certificate must cover two wildcard levels (`*.*.apps.example.com`), which
  Let's Encrypt wildcards and Cloudflare Universal SSL do not.
- `flat`: `<app-slug>--<organization-slug>.apps.example.com`. One label under
  the base, so a single `*.apps.example.com` wildcard certificate covers every
  app. Organization slugs never contain `--`, so the address stays unambiguous
  even when an app slug does. The combined label must fit in 63 characters.

A single-organization installation can drop the organization from its
addresses: set `EXECUTOR_APP_UI_DEFAULT_ORGANIZATION` to that organization's
slug and its apps are published as `<app-slug>.apps.example.com`. Other
organizations keep the format above. Each app still has exactly one address;
the other spellings are refused.

Changing the format or the default organization changes app addresses;
sessions on the old addresses end.

App code can reach only public addresses. Requests to the dashboard origin go
straight to the server, so the built-in Executor app works when that origin
resolves to a private address. Set `EXECUTOR_APPS_ALLOW_PRIVATE_FETCH=true` to
let app code reach other private network addresses. Worker builds require npm
package names and registry versions, ranges or dist-tags. Tarballs and redirects
must stay on the configured registry's origin, including when using a private
`EXECUTOR_NPM_REGISTRY`. Replace URL, Git, file, link and alias dependencies with
registry versions before redeploying. A Worker install allows 1,000 packages,
256 MiB downloaded, 512 MiB unpacked, 32 MiB of metadata per package and 50,000
entries across all archives. Unpacked bytes include tar headers and padding.
The original app format has a four-minute compile deadline including declaration.

Git pushes to app repositories accept packs up to 1 GiB by default, enough for
a full public-file tree plus source and Git overhead. Set
`EXECUTOR_GIT_MAX_PUSH_BYTES` to a positive byte count to change this limit for
new and existing repositories. The HTTP body allows an additional 4 MiB for Git
commands. Clone responses do not count against this limit.

Host-side MCP import and OAuth requests have a separate exact-origin allowlist.
Set `EXECUTOR_URL_ALLOW_HTTP_ORIGINS` to a JSON array of HTTP or HTTPS origins,
for example `'["https://mcp.example.com"]'`, to reach that origin when it resolves
to a private address. Entries include the scheme, hostname and optional port,
with no path or trailing slash. Other origins remain subject to the default
network restrictions. Allowlist each origin used by the MCP server's OAuth
metadata and endpoints separately. For an internal CA, set `NODE_EXTRA_CA_CERTS`
to a PEM CA bundle mounted in the container; TLS verification still applies.

Upgrades apply pending data steps at startup, before serving, and log a summary
line starting `Data step pass finished`. Set `EXECUTOR_DATA_STEPS=report` to hold
them: each start then logs what they would change and writes nothing.

Optional OIDC SSO and observability settings are listed in [compose.yaml](compose.yaml).

## Diagnose startup

```sh
docker compose -f apps/hosted/self-host/compose.yaml ps
docker compose -f apps/hosted/self-host/compose.yaml logs --tail 100 server
```

The server opens its database as soon as it starts and logs
`Executor is still starting` every 15 seconds until it can serve requests, then
`Executor is ready at <BETTER_AUTH_URL>`. Until then every request, including
`/health`, gets an immediate `503` with `Executor is starting`. The first boot creates the database,
which can take a minute or more on slower hardware. The image's health check
allows two minutes for that before failures count.

The first source build downloads its dependencies. Later builds reuse Docker's
cache. The Compose commands above build from source and do not depend on the
published container image. For the published installation, use
`docker logs --tail 100 executor-v2` and `docker inspect executor-v2` to inspect
startup and health.

## App worker retirement

Look for `App worker retirement attempted` in `docker logs` or the product's
telemetry logs. Each entry gives the number of `attempts` in one batch and its
`reason`, either `idle` for workers past the idle limit or `capacity` for workers
selected to make room. Its `retired` list names up to 64 workers of the batch,
each by `app` id, `kind` (`worker` for the app's code, `facet` for its data
facet) and `idleSeconds` since its last call ended. A batch larger than 64 lists
the first 64 and still counts every worker in `attempts`. Entries never carry
account or connection ids.

The server sends each entry before it starts that batch's unloads, so it usually
appears just before the workerd termination lines it explains. Delivery is best
effort. An entry cannot confirm shutdown.

## Unresponsive app code

workerd runs a process's JavaScript on one thread, and the open-source workerd does not enforce CPU
limits. App code therefore runs in its own workerd process: the host starts an app process (the
apps runner, app data and the workflow engine) beside the product process (the product, its
database and the dashboard), and the two talk over private Unix sockets in the host's temporary
directory.

An app that loops without awaiting stops only the app process. Once that process has answered, the
host probes it every `EXECUTOR_APP_WATCHDOG_INTERVAL` seconds (default 3). After
`EXECUTOR_APP_WATCHDOG_FAILURES` silent probes in a row (default 10, about 30 seconds), it logs
`Executor watchdog: the app process did not answer …` and restarts that process alone. The
dashboard, API and MCP keep answering; calls to apps fail until the app process is back, and the
call that was running when it stopped returns an error. Writes an app committed before the restart
are kept; a transaction still open in the stopped call is not. Treat an interrupted tool call or
workflow step as possibly run once already, and use idempotency keys for external effects.

A workflow step that stops the process on every attempt ends its run once it has used its retry
limit (`retries.limit + 1` attempts, 6 by default), instead of running again after every restart.
A workflow body that stops the process between steps ends its run after it starts three times in a
row without reaching a step or a sleep. Sleeping and waking never count toward that limit, because
the body reaches a sleep before each wake.

The product process has its own watchdog. Once the product has answered its first health check, the
host probes `/health` every `EXECUTOR_WATCHDOG_INTERVAL` seconds (default 10). After
`EXECUTOR_WATCHDOG_FAILURES` failed probes in a row (default 9, about 90 seconds), it logs
`Executor watchdog: the product did not answer …` and cuts public requests without draining.
It then sends SIGTERM to workerd, gives the product and apps five seconds together to stop,
kills any that are still running, and exits non-zero. Run the container with a restart policy such
as `restart: unless-stopped` (the bundled compose file sets it), so a fresh process starts.
`EXECUTOR_WATCHDOG=off` turns both watchdogs off.

`EXECUTOR_APP_PROCESS=shared` runs app code in the product's process as earlier releases did; then
only the product watchdog applies, and a looping app restarts the whole host. Exports always use
one process.
