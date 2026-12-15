# 20261215-1417-gated-architecture-review Keep session cleanup and target edits consistent

- **status**: completed
- **createdAt**: 2026-12-15 14:17
- **approvedAt**: 2026-12-15 14:45
- **relatedTask**: 20261215-1412-gated-architecture-review

## Context

The initial tree was `ad3d8142`. The first isolated build used `eba9ca05`. The final code snapshot was `79c3984dc737637973c115964c3a69ef476b8260`. The only source change between the two builds was formatting in the SSH server. The review covered the 17-crate workspace, 25 migration registrations, the React application, API contracts, CI and delivery scripts. Implementation review was selective. Source links point to the corresponding code after the changes.

### Confirmed findings before implementation

| Priority | Observed outcome | Cause and evidence |
|---|---|---|
| P1 | Deleting one closed session also deleted a second session that ended during cleanup. The API returned 2, the audit listed 1, and the second recording file remained without metadata. | A disposable SQLite trigger ended the second session immediately after the audit insert. [Bulk deletion](../../crates/gated-admin/src/api/sessions_list.rs#L202) uses the original IDs for recordings and logs, then [deletes all ended sessions](../../crates/gated-admin/src/api/sessions_list.rs#L258). |
| P1 | Editing only a MySQL target description in Chromium returned 200 but changed two account bindings to one, cleared the role mapping, and reset the default database and an 8192 B/s limit to null. | The [drawer](../../web/src/features/targets/components/target-form-drawer.tsx#L298) sends only the primary account. The [update hook](../../web/src/features/targets/hooks/use-targets-queries.ts#L421) rebuilds options through the form model. The [server](../../crates/gated-admin/src/api/targets.rs#L366) replaces the submitted fields and [clears mappings](../../crates/gated-admin/src/api/targets.rs#L624) for removed accounts. |
| P1 | Both RDP and VNC opened the SQL console from the admin detail page. Chromium reached `/ui/sessions` and made a database request for each. | [Admin Connect](../../web/src/features/admin/config/admin-target-detail-page.tsx#L36) casts the target kind to a terminal kind. The [store](../../web/src/store/app-store.ts#L87) opens SQL for every non-SSH terminal. The [user page](../../web/src/features/user/target-detail-page.tsx#L46) already routes desktops correctly. |
| P2 | Deleting a desktop recording with an absent payload left its index on disk and removed the metadata. Other I/O errors can also leave files without a retry path. | [Removal](../../crates/gated-core/src/recordings/mod.rs#L183) exits before processing the index. [Single deletion](../../crates/gated-admin/src/api/sessions_detail.rs#L196), bulk deletion and [retention](../../crates/gated-core/src/db/mod.rs#L232) proceed after errors. |
| P2 | With 101 accounts, Chromium showed 100 and found zero matches for the last account. The API returned that account on page 2 and for an exact name search. The target picker uses the same incomplete list. | [The client](../../web/src/shared/lib/api/accounts.ts#L15) requests only [the default page](../../crates/gated-admin/src/api/accounts.rs#L230). The [page](../../web/src/features/admin/config/admin-accounts-page.tsx#L38) filters and counts locally. |
| P2 | A target moved from a reachable local test port to a closed one still showed reachable until rechecked. | [Updating the target](../../crates/gated-admin/src/api/targets.rs#L353) leaves the status intact. [Results](../../crates/gated-core/src/target_status.rs#L84) are keyed only by target ID, including results from checks already running. |
| P2 | The SSH filter showed 1 of 3 live rows in Chromium. The API returned SSH, WebSSH and WebSFTP. RDP and VNC also lack filters in the session and target lists. | The [live filter and counters](../../web/src/features/admin/monitor/admin-sessions-page.tsx#L51) use string prefixes. The [server filter](../../crates/gated-admin/src/api/sessions_list.rs#L73) has a separate family map. [Admin](../../web/src/features/admin/config/admin-targets-page.tsx#L187) and [user](../../web/src/features/user/targets-page.tsx#L220) target filters each list four kinds. |
| P2 | List latency increases with repeated per-row queries. | [Admin targets](../../crates/gated-admin/src/api/targets.rs#L110) fetch bindings per row. [My targets](../../crates/gated-admin/src/http_service/api/targets_list.rs#L87) serially calls [four lookups](../../crates/gated-core/src/config_providers/db.rs#L505) per ordinary target. [Account summaries](../../crates/gated-admin/src/api/accounts.rs#L269) count references individually. |

With SQLite and an unoptimized GNU debug binary, median admin list times for 1, 100 and 500 local targets were 1.80, 38.45 and 178.64 ms. The portal list with 500 granted targets took 704.35 ms. Each figure uses five requests after one warm-up. These are local baselines. The two clients used different HTTP libraries.

### Verification

- Rust 1.95.0 on x86_64 GNU Linux passed `cargo test --workspace --all-features --locked --no-fail-fast` with 453 tests, the all-feature debug build, Clippy for all targets, and the final format check. The initial format check returned 1 at `session.rs:1160,1215,3024` on `eba9ca05`.
- Bun 1.4.0 with existing dependencies passed the Vite build, typecheck, lint, i18n parity, and 601 Vitest tests in 118 files. The build reported a 986.93 kB minified entry chunk. Both OpenAPI snapshots, generated types, both language indexes (116 admin and 47 user operations), and the generated config schema matched.
- 132 distinct integration cases ultimately passed across selected suites. Scope included target and account operations, SSH, SFTP, web terminal, recording and replay, xrdp, VNC, HTTP routing, native MySQL and PostgreSQL, SQL console result and time limits, metrics, ACME with Pebble, first start, encrypted backup and restore. The temporary test copies used different port ranges to avoid local collisions. No assertions were changed.
- Initial failures were `ENOENT: no such file or directory, open` at `misc/data-dir.test.ts:119`, `Expected: 0` / `Received: 1` at `db/mysql-native.test.ts:206,292`, and `error: Executable not found in $PATH: "sshpass"` in three SSH cases. Retests passed with a non-interactive process session, the MariaDB client plugin directory, and the missing SSH client helper. The first browser harness attempts required correcting the temporary SQLite open mode and input delivery. All browser findings above were reproduced after the harness was working.
- Coverage excludes the full integration matrix, a live Kubernetes cluster, external identity providers, Windows NLA and resize, non-SQLite gateway storage, production performance and release packages. The [SSO deep check](../../crates/gated-core/src/healthcheck.rs#L230) currently reports a warning for configured providers without checking reachability. [Command](../../crates/gated-admin/src/api/command_records.rs#L172) and [file](../../crates/gated-admin/src/api/file_records.rs#L112) history still scan matching recordings before pagination. Both are follow-up items.

## Proposal

1. **Session cleanup.** Use the same ID set for the audit, recording paths, logs and final deletion. Keep the existing pre-delete audit. Share file removal between manual cleanup and retention. Treat a missing payload and missing index independently, and retain retryable metadata on other I/O errors. Keep filesystem work outside database transactions. Test the interleaving above, a missing payload, a failed unlink and a successful retry.
2. **Target edits.** Build updates from the latest typed API response and the fields explicitly edited. Preserve unedited protocol options, limits, secondary bindings and role mappings. Omit unchanged bindings under the existing PUT contract. Retain the explicit empty list for switching to inline mode. Invalidate reachability in the update transaction only on endpoint changes and discard late results for changed or deleted endpoints. Test description-only edits across target kinds and a check completing after an address change.
3. **Protocol handling.** Share the connection destination choice between the two detail pages and the list. Use explicit desktop, terminal and SQL destinations. Match live and historical protocol families, include desktop filters, and verify browser navigation and filtered counts using representative sessions.
4. **Lists.** Read all pages for the current client-side account list and picker, keeping cancellation support. Batch reference counts and target bindings, and load the portal user's eligible targets as a set. Preserve ordering, existing visibility rules and response shapes. Verify 0, 100, 101 and 501 accounts, compare IDs against existing behavior, count SQL queries for 1 and 500 targets, then repeat the timing sample.

The critical final delete predicate should retain the original selection, even if other sessions have ended in the meantime.

```rust
Session::Entity::delete_many()
    .filter(Session::Column::Id.is_in(ids))
    .filter(Session::Column::Ended.is_not_null())
```

For each step, run the regression case against the unmodified behavior first, make the smallest change that passes, then run the relevant suites and contract checks.

## Risks

Files and database transactions can fail independently. Retries must tolerate files already removed. Large ID sets need bounded batches. Preserve explicit account removal and distinguish it from an unchanged form. Avoid loading account details that summaries do not need. Compare query results for multi-role users and expired grants before switching the list implementation.

## Scope

Keep the single binary, existing crates, stored schema and public response shapes. Begin with steps 1–3 for the high-impact cases, then optimize the lists. No new services, dependencies or deployment changes. Protocol filter extensions require updating the existing API reference.

## Alternatives

The smallest first release can limit work to the three P1 paths. Server-side pagination of all inventories would reduce transfer size but requires a separate design for global counts and bulk selection. Defer that contract change until the measured batch-query improvements are known.

## Annotations

Approved for all four steps on 2026-12-15 at 14:45 UTC.

## Implementation and verification

- Session deletion now uses the audited IDs in batches of 500 and commits the metadata changes together after file removal. The payload and index may independently be absent. Manual deletion reports other I/O failures. Retention and empty terminal cleanup leave failed recordings available to retry. An audit records the requested deletion before any file is removed. Files already removed cannot be restored by a database rollback.
- The edit form sends changed fields to the update hook. It loads current values, keeps the remaining bindings and options and only synchronizes roles after an explicit change. Address changes invalidate reachability in the update transaction. Checks validate the current endpoints before writing results in batches of 100.
- Admin and user pages share the connection destination and protocol choices. Historical and live sessions recognize the web and desktop protocols. The API reference and generated contracts include RDP and VNC.
- The account list and picker read successive 500-row pages. The backend batches counts and bindings. The portal queries granted targets with unexpired roles and keeps ticket sessions scoped to the named target.

### Local comparison

Each run used a GNU Linux debug binary, SQLite, one binding per target and one user with access to all the seeded targets. Timings are medians of five requests after warm-up with SQL logging disabled. Query counts come from separate runs with SQL logging enabled. The harness compared names, order, grants, bindings and reference counts. The earlier exploratory sample used different fixtures.

| List with 500 rows | Queries before | Queries after | Median before | Median after |
|---|---:|---:|---:|---:|
| Admin targets | 501 | 2 | 190.99 ms | 20.57 ms |
| User targets | 2,004 | 5 | 638.16 ms | 12.56 ms |
| Accounts | 501 | 2 | 146.89 ms | 16.28 ms |

Query counts after the change were the same at 1, 100 and 500 rows. Larger target lists use another binding query per batch. These timings do not predict production throughput.

### Final checks

- Passed 458 Rust tests, Clippy, formatting, the all-feature debug build, 619 web tests in 119 files, typecheck, lint, i18n, Vite, config schema comparison and both OpenAPI checks. The Vite entry chunk is 987.03 kB minified. The existing vendored SQLx warnings remain.
- Passed 84 distinct integration cases across 28 files, including the 501-session batch, failure and retry, role expiry, ticket scope, target edits, SSH, WebSSH, RDP and VNC. Repeated runs of the same cases are counted once. Test processes used temporary ports, a matching GNU loader and local test dependencies.
- Chromium confirmed a description-only edit preserved both MySQL bindings, the role mapping, default database, TLS and limit. Search found account 501. Both desktop links reached the desktop viewer. The SSH filter showed SSH, WebSSH and WebSFTP.
- Verification ran on isolated data. The exclusions from the investigation still apply. No data migration or recovery of previously removed records is included.
