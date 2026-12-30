# Fork migration numbering

Migration IDs already issued by the fork are immutable. Never reuse an ID for a different migration, rename an applied journal entry, or relabel the database to bypass an upgrade. During upstream sync, compare both migration journals before appending new steps.

PR #92 keeps Cloud `14_v1_import_failed_keeps_id` unchanged. Upstream's IDs 14–16 are appended on this fork as:

| Upstream ID | Fork ID | Name                          |
| ----------- | ------- | ----------------------------- |
| 14          | 15      | `v1_import_into_integrations` |
| 15          | 16      | `v1_legacy_urls`              |
| 16          | 17      | `v1_captured_api_keys`        |

The mapping lives in `apps/hosted/cloud/src/implementation/migrations.ts` (`private_cloud_migrations`). Future syncs must retain it and append after the highest issued fork ID, not copy upstream numbering over existing entries. Cloud migrations run before server replacement: keep the running server online and compatible, including after deployment failure.

The separate `apps_host_migrations` journal reserves `28_approval_human` for the `human` columns on saved approvals and questions. Both default to false for existing rows. Preserve that ID and name on future syncs.

It also reserves `29_account_check_runs` (#170) for the nullable `health_recorded_at`, `health_generation`, `health_deployment`, `rejected_deployment` and `rejected_recorded_at` columns on `apps_host_account_checks`. Existing rows keep null there and are reported as not current. Preserve that ID and name on future syncs.

The sync to upstream `cea3f86c3` retains Cloud 14–17 as issued and maps
upstream's new Cloud migrations as follows (#194):

| Upstream ID | Fork ID | Name                                   | Status   |
| ----------- | ------- | -------------------------------------- | -------- |
| 17          | 18      | `package_registry`                     | Included |
| 18          | 19      | `package_blob_mime_type`               | Included |
| 19          | 20      | `drop_legacy_public_listings`          | Deferred |
| 20          | 21      | `drop_dead_v1_import_and_setup_tables` | Deferred |

`private_hosted_migrations` retains 1–12 and includes `13_oauth_token_indexes`;
`14_drop_account_groups` is deferred. Neither journal records deferred steps.
`private_hosted_migrations` appends `15_remembered_approvals` (#120) for the
`hosted_remembered_approvals` and `hosted_remembered_approval_accounts` tables
and nullable `hosted_tool_calls.remembered_grant_id` column, preserving ID 14
for deferred `14_drop_account_groups`.
`private_local_migrations` appends `4_remembered_approvals` (#120) for the
`local_remembered_approvals` and `local_remembered_approval_accounts` tables
and nullable `local_tool_calls.remembered_grant_id` column.
`apps_host_migrations` moves to the extracted module with fork IDs 28 and 29
and their SQL unchanged.

`apps_host_migrations` reserves `30_account_identity` (#188) for nullable `identity_info`, `identity_checked_at`,
`identity_generation` and `identity_deployment` columns on `apps_host_account_checks`.
An old profile has no trustworthy identity timestamp; leave these null until
a passing check supplies an identity. Older writers continue to use `info`.
Preserve that ID and name on future syncs.

The sync to upstream `7bfef1b16` adds no Cloud journal entries. Cloud upstream
19–24 remain deferred, including the four new cleanup steps.

| Upstream Cloud ID | Name                                |
| ----------------- | ----------------------------------- |
| 21                | `drop_setup_skip_assignments`       |
| 22                | `drop_v1_session_handoff`           |
| 23                | `drop_org_setup_edit_triggers`      |
| 24                | `drop_org_setup_domain_and_applied` |

Hosted keeps its issued IDs and the deferred gap at 14. The two new indexes
are built concurrently on an existing Postgres database before the journal
steps record them. A fresh database creates any missing indexes in the steps.

| Upstream hosted ID | Fork ID | Name                                    | Status   |
| ------------------ | ------- | --------------------------------------- | -------- |
| 15                 |         | `drop_personal_accounts_backup`         | Deferred |
| 16                 |         | `drop_dead_account_and_connection_cols` | Deferred |
| 17                 | 16      | `tool_call_status_index`                | Included |
| 18                 | 17      | `tool_call_app_index`                   | Included |
