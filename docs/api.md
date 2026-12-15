# Gated Backend HTTP API Reference

English | [简体中文](api.zh-CN.md)

This document lists every HTTP endpoint the backend exposes, with request and
response shapes.

Conventions:

- Path parameters are written as `:name`.
- `[OAS]` marks OpenAPI routes (listed in `/api/openapi.json` or `/admin/api/openapi.json`); `[raw]` marks raw / upgrade routes (WebSocket, streaming, file transfer).
- Field types use TS-style notation: `string`, `number`, `uuid` (string), `date-time` (RFC 3339 UTC string), `T[]`, `T | null`, `?: T` (optional).
- Fields marked **secret — write-only** appear only in write requests; fields marked **secret — one-time reveal** appear once in the create response and are never returned by any read endpoint.

Source locations:

- `crates/gated-admin/src/api/**` — admin OpenAPI
- `crates/gated-admin/src/http_service/api/**` — user OpenAPI and raw endpoints
- `crates/gated-admin/src/http_service/mod.rs`, `crates/gated-admin/src/lib.rs`, `crates/gated/src/commands/run.rs` — explicit route mounting

Error responses carry the reason as a JSON string (`Json<String>`), plain text (internal errors and middleware refusals such as `403 "administrator role is required"`) or, for SFTP and a few structured errors, an object with `error` / `message`. `404` responses and some `409` / `429` responses have no body. The web client shows the reason, or a generic message for the status when there is none, in a global toast.

---

## 1. User API (prefix `/api`)

### 1.1 Authentication (`auth.rs`)

#### `POST /api/auth/login` — `login` [OAS]

- Summary: start or advance the HTTP session's `AuthState` with username + password.
- Path / Query: none.
- Body (`Json<LoginRequest>`):
  - `username: string`
  - `password: string` (secret — write-only)
- Responses:
  - `201 Created` — empty body; the server writes or refreshes the `gated-http-session` cookie and stores `SessionAuthorization::User(username)` in the session.
  - `401 Unauthorized` — `Json<LoginFailureResponse> { state: ApiAuthState }`. `Failed` = rejected; `*Needed` means the password was accepted but another factor is required.

#### `POST /api/auth/otp` — `otpLogin` [OAS]

- Summary: submit a TOTP code as the next factor of the session's `AuthState`.
- Body: `{ otp: string }` (secret — write-only).
- Responses:
  - `201 Created` — empty body; the session is upgraded as for `login`.
  - `401 Unauthorized` — `Json<LoginFailureResponse>`; `NotStarted` means the session has no `auth_state_id`.

#### `PUT /api/auth/session-lifetime` — `set_session_lifetime` [OAS]

- Summary: choose how long the caller's browser session stays signed in without activity. Works before sign-in (the login page sets it) and after.
- Body: `{ seconds: u64 }`, one of `session_lifetime_options` from `/api/info`.
- Responses: `204 No Content`; `400` `Json<String>` when the value is not offered.
- The session ends after this long without activity. Every request of the session counts, except `GET` requests to the endpoints the web UI polls or refetches by itself (`BACKGROUND_PATHS` in `http_service/session.rs`: `/admin/api/sessions`, `/admin/api/management-sessions`, `/admin/api/command-reviews`, `/admin/api/system/update`, `/api/admin/encryption/lock-status`, `/api/auth/session`, `/api/auth/state`, `/api/auth/web-auth-requests`, `/api/profile/sessions`, and paths below them).

#### `GET /api/auth/session` — `check_session` [OAS]

- Summary: whether the caller's browser session is still signed in, and for how long without further activity. Does not count as activity; the SPA polls it once a minute and when the tab becomes visible, and returns to the login page once the session is gone. The user menu shows `expires_in` as a countdown.
- Responses: `200` `{ expires_in }` (seconds) / `401`.

#### `POST /api/auth/activity` — `report_activity` [OAS]

- Summary: mark the caller's browser session as used now, so it stays signed in for its lifetime from now. The SPA calls it on navigation (at most once a minute), which may send no other request when the page data is cached. Wrapped in `require_auth`.
- Responses: `204 No Content`.

#### `POST /api/auth/logout` — `logout` [OAS]

- Summary: clear the current session and drop its server-side handle in the `SessionStore`.
- Body: none.
- Responses: `201 Created`, empty body.

#### `GET /api/auth/state` — `get_default_auth_state` [OAS]

- Summary: return the in-progress `AuthState` referenced by the session's `auth_state_id`.
- Responses:
  - `200 OK` — `Json<AuthStateDescription>`.
  - `404 Not Found` — the session has no `auth_state_id`, or the state is gone from the store.

#### `DELETE /api/auth/state` — `cancel_default_auth` [OAS]

- Summary: force-reject the session's in-progress `AuthState`, remove it from the store and clear the id from the session.
- Responses:
  - `200 OK` — `Json<AuthStateDescription>` (`state: Failed`).
  - `404 Not Found` — no state attached to the session.

#### `GET /api/auth/web-auth-requests` — `get_web_auth_requests` [OAS]

- Summary: list every `AuthState` of the current user that is waiting for browser approval. Wrapped in `require_auth`; the caller must be `Session::User`.
- Responses:
  - `200 OK` — `Json<AuthStateDescription[]>`.
  - `404 Not Found` — the authorization is not `Session::User` (for example `UserToken` / `AdminToken` / `Ticket`).
  - `401 Unauthorized` — rejected by `require_auth` (no credentials).

#### `GET /api/auth/state/:id` — `get_auth_state` [OAS]

- Summary: fetch an `AuthState` by id; it must belong to the current user (checked by username).
- Path: `id: uuid`.
- Responses: `200 OK` `Json<AuthStateDescription>` / `404` / `401` (as above).

#### `POST /api/auth/state/:id/approve` — `approve_auth` [OAS]

- Summary: add `WebUserApproval` to the given `AuthState`; `complete` it if the policy is now satisfied.
- Path: `id: uuid`.
- Responses: `200 OK` `Json<AuthStateDescription>` (may be `Success`) / `404` / `401`.

#### `POST /api/auth/state/:id/reject` — `reject_auth` [OAS]

- Summary: reject the given `AuthState`.
- Path: `id: uuid`.
- Responses: `200 OK` `Json<AuthStateDescription>` (`state: Failed`) / `404` / `401`.

#### `POST /api/auth/state/continue` — `continue_default_auth` [OAS]

- Summary: called by the browser that started a login once its remaining factor was granted by web approval on another device. The approve endpoint runs in the approver's session, so it cannot authorize the requester's HTTP session.
- Responses: `200 OK` `Json<AuthStateDescription>`; when the state is `Success` it also authorizes the current session, clears `auth_state_id` and writes an `auth_web_approval_succeeded` audit entry. `404` when the session has no `auth_state_id` or the state is gone from the store.

#### `GET /api/auth/web-auth-requests/stream` — `api_get_web_auth_requests_stream` [raw]

- Upgrades to a **WebSocket** (not SSE). Requires `Session::User`; otherwise `require_auth` returns `401`.
- After the upgrade, every `auth_state_store.subscribe_web_auth_request()` broadcast whose username matches the current user is sent as a `Message::Text(payload)`, where the payload is the bare `AuthState` UUID. The client then fetches details with `GET /api/auth/state/:id`. There is no heartbeat; any send or receive error closes the connection.

### 1.2 SSO (`sso_provider_list.rs`, `sso_provider_detail.rs`)

#### `GET /api/sso/providers` — `get_sso_providers` [OAS]

- Summary: list the configured SSO providers (sorted by `label`).
- Responses: `200 OK` `Json<SsoProviderDescription[]>`.

#### `GET /api/sso/providers/:name/start` — `start_sso` [OAS]

- Summary: start the SSO flow: build the callback URL (it must pass the provider's `return_domain_whitelist`), create an `SsoLoginRequest` and store the `SsoContext` in the session.
- Path: `name: string`.
- Query: `next?: string` — relative path to return to after SSO succeeds (stored in `SsoContext.next_url`).
- Responses:
  - `200 OK` — `Json<StartSsoResponseParams> { url: string }`.
  - `404 Not Found` — no matching provider.

#### `GET /api/sso/return` — `return_to_sso` [OAS]

- Summary: OAuth/OIDC callback (the provider sends the browser back here with `?code=`). Verifies the code, exchanges it for an ID token, maps the email to a username, completes the `AuthState`, applies SSO group → role mappings, then redirects to `next_url`.
- Query: `code?: string`.
- Responses:
  - `307 Temporary Redirect` — `Location` is `<next_url>` (success) or `/ui/?login_error=<msg>` (failure). If `next_url` starts with `/` and `SsoContext.return_host` was recorded, it is rewritten to `https://<return_host><next_url>`. On success the session becomes a user session and stores `SsoLoginState`.

#### `POST /api/sso/return` — `return_to_sso_with_form_data` [OAS]

- Summary: the equivalent endpoint for providers using `response_mode=form_post` (Apple and others).
- Body: `Form<ReturnToSsoFormData>` (`application/x-www-form-urlencoded`) `{ code?: string }`.
- Responses: `200 OK` `Html<string>` — a page that sets `location.href = <url>`.

#### `GET /api/sso/logout` — `initiate_sso_logout` [OAS]

- Summary: start single logout at the IdP with the ID token from the session's `SsoLoginState`; the local session is cleared first regardless of the outcome.
- Responses:
  - `200 OK` — `Json<StartSloResponseParams> { url: string }`.
  - `400 Bad Request` — the session has no `SsoLoginState`.
  - `404 Not Found` — the configured provider has been removed.

### 1.3 Instance info and targets (`info.rs`, `targets_list.rs`)

#### `GET /api/info` — `get_info` [OAS]

- Summary: instance and session information used by the SPA at startup.
- Responses: `200 OK` `Json<Info>`. `site_title` (`null` when unset) is returned to unauthenticated requests too, for the login page. Without authentication `version` and `ports.*` are `null`; `setup_state` is returned only to admins and only while the user or target count is ≤ 1. `session_lifetime` is the idle lifetime of this session in seconds (default `admin.session_max_age`); `session_lifetime_options` lists the choices: 30 min, 1 h, 4 h, 8 h, 24 h up to `admin.cookie_max_age`, plus the default.
- `max_api_token_duration_seconds` (`null` = no limit or not signed in) is the longest lifetime of an API token the user may create.
- `mfa_setup_required` is `true` while MFA is required and the signed-in user has no OTP device. Every other call of that user is then answered `403` with the header `X-Gated-Mfa-Setup-Required: 1`, except sign-in and sign-out, `/api/info` and the two OTP enrollment calls (see `docs/architecture/auth.md`, "Required MFA").
- A request authenticated by a user API token is answered `403` on every endpoint, this one included, that is not listed in `admin.user_api_token_allowed_endpoints` when that config list is set (entries `"<METHOD> <path>"`, a trailing `*` matches a prefix). Sessions and the admin token are not limited.

#### `GET /api/targets` — `get_targets` [OAS]

- Summary: list the targets the current principal can access. Wrapped in `require_auth`.
- Query: `search?: string` — case-insensitive substring of the target name or group name.
- Responses: `200 OK` `Json<TargetSnapshot[]>`. A ticket session sees only the ticket's target. `status` is the target's last reachability check (`TargetStatusInfo`, see §2.5) or `null` when never checked; users can read it but only admins can run a check.

#### `GET /api/targets/:name/accounts` — `get_target_accounts` [OAS]

- Summary: the accounts the current user must choose between to connect to the target.
- Responses: `200 OK` `Json<string[]>` — account names, sorted, only when the user's roles map the target to more than one account; otherwise `[]` (nothing to choose). `404` when the target is unknown or not authorized.

> **Per-role accounts.** Each target↔role binding may name one of the target's bound accounts (`target_roles.account_id`, set with `PUT /admin/api/targets/:id/roles/:role_id/account`). A user signs in with the account of the role that granted access; a binding without an account uses the target's default login (the primary account, or the inline credentials). When the user's roles lead to several accounts, the user picks one:
> - native SSH / MySQL / PostgreSQL clients: `<user>:<target>:<account>` (or `<user>#<target>#<account>`) as the login name; without it the connection is refused with the list of choices;
> - web terminals, the file manager and the SQL console: the `account` query parameter (the UI asks before connecting).
>
> Naming an account the user's roles do not map to is refused. Each selection writes a `Target account selected` audit entry (`account`), a refusal a `Target account not selected` entry. Limitations: HTTP targets always use the default login; the inline-credential login cannot be named, so it is reachable only when it is the user's only choice.

> Every `/api/profile/*` endpoint (§1.4–§1.7) answers `403` to a ticket session: a ticket reaches one target, never the account behind it.

### 1.4 Own credentials (`credentials.rs`)

> All of these paths are wrapped in `parameters_based_auth`: when `parameters.allow_own_credential_management = false`, **every** endpoint returns `403 Forbidden` with the plain text `"Credential management is disabled"` instead of the OpenAPI `403` variant.

#### `GET /api/profile/credentials` — `get_my_credentials` [OAS]

- Responses: `200 OK` `Json<CredentialsState>` / `401 Unauthorized` (the principal does not resolve to a `User`) / `403` (parameter switch). `password_policy` carries the rules a new password must satisfy.

#### `POST /api/profile/credentials/password` — `change_my_password` [OAS]

- Body: `{ old_password: string, password: string }` (secrets — write-only).
- Responses: `201 Created` `Json<PasswordState>` (the literal `"Set"`) / `400` `Json<string>` when the new password breaks the password policy (the message names what is missing) / `401` / `403`.

#### `POST /api/profile/credentials/public-keys` — `add_my_public_key` [OAS]

- Body: `Json<NewPublicKeyCredential> { label: string, openssh_public_key: string, password?: string, otp?: string }`.
- A browser session confirms the user's identity: `otp` when an OTP is enrolled, otherwise `password`; a user with neither (SSO only) needs none. API tokens need none. Each request is confirmed; there is no grace window.
- Responses: `201 Created` `Json<ExistingPublicKeyCredential>` / `400 Bad Request` `Json<string>` (not an OpenSSH public key, or `confirmation required: otp|password`) / `401` (confirmation rejected; an OTP code is single-use) / `403` / `429`. The key is stored as `<type> <base64>` without its comment; returns the stored `openssh_public_key` and its SHA256 `fingerprint`.

#### `DELETE /api/profile/credentials/public-keys/:id` — `delete_my_public_key` [OAS]

- Path: `id: uuid`.
- Responses: `204` / `401` / `404` / `403`.

#### `POST /api/profile/credentials/otp/begin` — `begin_my_otp` [OAS]

- Starts OTP enrollment: the server generates the secret and keeps it pending confirmation for 10 minutes. Only the provisioning URI is returned, never the raw secret.
- Responses: `201 Created` `{ provisioning_uri: string }` (`otpauth://`) / `401` / `403` (including ticket sessions).

#### `POST /api/profile/credentials/otp` — `add_my_otp` [OAS]

- Confirms OTP enrollment: Body `{ otp: string }`, a current code for the secret generated by `begin`. Only then is the credential stored and `Totp` pushed onto the `http`/`ssh` policies.
- Responses: `201 Created` `Json<ExistingOtpCredential> { id: uuid }` / `401` / `403` `Json<string>`: no enrollment in progress or it expired (10 minutes, or a gateway restart), a wrong code, a code already used, or a ticket session.

#### `DELETE /api/profile/credentials/otp/:id` — `delete_my_otp` [OAS]

- If the user has no OTP left afterwards, the `Totp` requirement is removed from the credential policy.
- Responses: `204` / `401` / `404` / `403` (parameter switch; or `Json<string>` when MFA is required and this is the user's last device).

#### `POST /api/profile/credentials/certificates` — `issue_my_certificate` [OAS]

- Body: `Json<IssueCertificateCredentialRequest> { label: string, public_key_pem: string }`.
- Responses: `201 Created` `Json<IssuedCertificateCredential>` with `credential` + `certificate_pem` (secret — one-time reveal) / `401` / `403`.

#### `DELETE /api/profile/credentials/certificates/:id` — `revoke_my_certificate` [OAS]

- Writes a `CertificateRevocation` row, then deletes the credential.
- Responses: `200 OK` with an empty body (the implementation uses the `Ok` variant, not `Ok(Json)`) / `401` / `404` / `403`.

### 1.5 Own API tokens (`api_tokens.rs`)

#### `GET /api/profile/api-tokens` — `get_my_api_tokens` [OAS]

- Responses: `200 OK` `Json<ExistingApiToken[]>` / `401`.

#### `POST /api/profile/api-tokens` — `create_api_token` [OAS]

- Body: `Json<NewApiToken> { label: string, expiry: date-time }`.
- Responses: `201 Created` `Json<TokenAndSecret> { token, secret }` (`secret` — one-time reveal) / `400` when `expiry` is not in the future / `401` / `400` when `expiry` is further away than `max_api_token_duration_seconds` allows / `403` when the request itself is authenticated by an API token (a token cannot issue another token).

#### `DELETE /api/profile/api-tokens/:id` — `delete_my_api_token` [OAS]

- Responses: `204` / `401` / `404`.

### 1.6 Own tickets (`tickets.rs`)

#### `GET /api/profile/tickets` — `get_my_tickets` [OAS]

- Responses: `200 OK` `Json<ExistingProfileTicket[]>` / `401`.

#### `POST /api/profile/tickets` — `create_my_ticket` [OAS]

- Body: `Json<NewProfileTicket>`:
  - `target_name: string` (must not be empty after trimming)
  - `expiry?: date-time | null` (must be in the future when given)
  - `number_of_uses?: int16 | null` (must be > 0 when given; `null` = unlimited)
  - `description?: string | null`
- Responses:
  - `201 Created` — `Json<ProfileTicketAndSecret> { ticket, secret }` (`secret` — one-time reveal).
  - `400 Bad Request` — `Json<string>`: `"target_name is required"` / `"expiry must be in the future"` / `"number_of_uses must be positive"`.
  - `401` / `403 Forbidden` — `Json<string> "not authorized for this target"`.

#### `POST /api/profile/tickets/:id/rotate` — `rotate_my_ticket` [OAS]

- Summary: replace the secret of one of the caller's tickets. The old secret stops working and the sessions opened with it end. Uses left and expiry are unchanged.
- Responses: `200 OK` `ProfileTicketAndSecret` (the new secret, returned once) / `401` / `404`.

#### `DELETE /api/profile/tickets/:id` — `delete_my_ticket` [OAS]

- Responses: `204` / `401` / `404`.

#### `POST /api/tickets/claim` — `claim_ticket` [OAS]

- No authentication. Signs the browser session in with a ticket; the recipient's link `/ui/ticket#<secret>` posts the secret from the URL fragment, so only this call consumes a use (`?gated-ticket=` consumed one on any GET, including a link preview).
- Body: `Json<ClaimTicketRequest> { secret: string }`.
- Responses:
  - `200 OK` — `Json<ClaimedTicket> { target_name: string, kind: TargetKind }`; the session is now `SessionAuthorization::Ticket` and one use is consumed.
  - `404 Not Found` — `Json<string>`: unknown, expired or used-up ticket, or its target no longer exists. The session is untouched.
  - `429 Too Many Requests` — the login limiter, keyed by client address.

### 1.6.1 Own sessions (`sessions.rs`)

#### `GET /api/profile/sessions` — `get_my_sessions` [OAS]

- The current user's own sessions, newest first, at most 500; management HTTP sessions are excluded.
- Responses: `200 OK` `Json<SessionSnapshot[]>` / `401`.

### 1.7 SQL console (`db_query.rs`)

> Errors from all four endpoints use the `DbError` envelope `Json<ErrorBody> { error: string }`; `429` also carries `Retry-After: <seconds>`. Status codes: `400 / 401 / 403 / 404 / 429 / 500 / 502`.
> All four accept `account?: string` in the query to choose the sign-in account (see §1.3); an unavailable or missing choice is `400`.

#### `GET /api/db/schemas/:target_name` — `get_db_schemas` [OAS]

- Path: `target_name: string` (`^[A-Za-z0-9._-]+$`, ≤ 128 characters).
- Responses: `200 OK` `Json<SchemaList> { schemas: string[], default_schema?: string, readonly: bool, kind: "MySql" | "Postgres" }`. System schemas (`mysql` / `performance_schema` / `information_schema` / `sys`, and `information_schema` / `pg_*`) are excluded.

#### `GET /api/db/tables/:target_name` — `get_db_tables` [OAS]

- Query: `schema: string` (required; missing or empty → `400 "schema query param required"`).
- Responses: `200 OK` `Json<TableList> { tables: { name: string, type: string }[] }`.

#### `GET /api/db/columns/:target_name` — `get_db_columns` [OAS]

- Query: `schema: string`, `table: string`.
- Responses: `200 OK` `Json<ColumnList> { columns: { name, data_type, nullable, primary_key }[] }`.

#### `POST /api/db/query/:target_name` — `run_db_query` [OAS]

- Body:
  - `sql: string` (must not be empty after trimming)
  - `limit?: int64 | null` (default 1000, clamped to [1, 10000])
  - `console_session_key?: string | null` (requests with the same key share one audit recording; the session id is a UUIDv5-style id built from the first 16 bytes of SHA-256(key))
- Responses: `200 OK` `Json<QueryResponse>` (see the schemas section).
- Behavior: `validate_readonly_sql` enforces the read-only constraint before execution (violations return `403`); 30 s server-side timeout; results are truncated (`truncated: true`) once rows reach `limit` or the JSON reaches 5 MiB.

### 1.8 Terminal WebSockets (not OpenAPI)

> All terminals accept `account?: string` in the query to choose the sign-in account (see §1.3). When the choice is missing or not available, the socket reports it in a `MSG_STATUS {status:"error"}` frame.

#### `GET /api/ssh/terminal/:target_name` — `api_ssh_terminal` [raw]

- Checks before the upgrade: `target_name` must match the pattern, otherwise `400 "Invalid target name"`; unauthenticated → `401 "Not authenticated"`; more than `MAX_SESSIONS_PER_USER = 10` concurrent sessions → `429 "Too many concurrent terminal sessions"`.
- After the upgrade frames are binary; the first byte is the message type, the rest is the payload:
  - `0x00 MSG_TERMINAL_DATA` — both directions: raw terminal bytes.
  - `0x01 MSG_RESIZE` — client → server: JSON `{ cols: u32, rows: u32 }`.
  - `0x02 MSG_STATUS` — server → client: JSON `{ status, message }`, `status` ∈ `"info" | "connected" | "closed" | "error" | "rate_limited"`.
    The `connected` frame also carries `details`: `{ session_id, address, username, host_key?: { algorithm, fingerprint } }`.
  - `0x03 MSG_HOST_KEY_VERIFY` — only when `ssh.host_key_verification = prompt` and the remote host key is unknown:
    - server → client: `{ status: "host_key_verify", algorithm, key_base64, fingerprint, host, port }`; `fingerprint` is the OpenSSH `SHA256:…` form, `host`/`port` the target address.
    - client → server: `{ accepted: bool }`, which must arrive within 60 s.
- Keepalive: the server sends `Ping` every 30 s. There are no custom close codes; errors are reported in a final `MSG_STATUS` frame.
- Host key errors: when a known host key differs, the `MSG_STATUS {status:"error"}` message starts with `Host key mismatch` and gives both the received and the known `SHA256:` fingerprints; when `auto_reject` refuses an unknown key, the message asks an admin to add it under Known hosts.

Database targets have no terminal endpoint; the web UI opens them in the SQL console (`/api/db/*`).

#### `GET /api/desktop/:target_name` — `api_desktop` [raw]

The browser desktop for `Rdp` and `Vnc` targets. See `docs/architecture/protocol-desktop.md` for the design.

- Query: `account?: string` (see §1.3), `width?: u16`, `height?: u16` (the viewer's window; an RDP target is asked for a desktop of that size, VNC ignores it).
- Checks before the upgrade: `target_name` must match the pattern, otherwise `400 "Invalid target name"`; a ticket for another target → `403`; unauthenticated → `401 "Not authenticated"`; more than 4 desktop sessions for the user or 32 in total → `429 "Too many concurrent desktop sessions"`.
- Text frames are JSON with a `type`:
  - gateway → viewer: `state { state: "connecting" | "connected" | "closed", message?, details?: { session_id, address, username, clipboard: bool } }`, `resize { width, height }`, `clipboard { text }`, `bell`, `error { message }`, `cursor_default`, `cursor_hidden`.
  - viewer → gateway: `pointer_event { x, y, buttons }` (bit 0 left, 1 middle, 2 right), `key_event { keysym?: u32, scancode?: u8, extended?: bool, down: bool }`, `wheel_event { x, y, vertical: bool, delta: i16 }`, `clipboard { text }`, `refresh`, `resize { width, height }`.
- Binary frames, gateway → viewer only: `[kind u8][x u16][y u16][width u16][height u16][data]`, little-endian; kind `1` raw RGBA, `2` JPEG, `3` cursor shape in RGBA with `x`, `y` as the hotspot.
- Authorization failures after the upgrade (no role on the target, unknown account) arrive as `state closed` with a message. Target errors arrive as `error` with a fixed sentence, followed by `state closed`.
- `clipboard` messages are dropped in both directions unless a role that grants the target has `allow_clipboard`; `details.clipboard` says which applies.
- The session is listed as `WebRDP` / `WebVNC`. Viewer messages are limited to 4 MiB and clipboard text to 1 MiB.

### 1.9 File manager (`sftp.rs`)

> Opens an SFTP subsystem on SSH targets through the gateway's own SSH client. Besides target authorization, the user needs at least one role with `allow_file_transfer = true` on that target, otherwise `403 "File transfer is not allowed on this target"`. Errors are `Json<SftpErrorBody> { error: string }`; status codes `400 / 401 / 403 / 404 / 409 / 413 / 429 / 500 / 502`. SFTP `NoSuchFile` → `404`, `PermissionDenied` → `403`, other SFTP statuses → `400`, transport errors → `502`.

- Account: every endpoint accepts `account?: string` in the query (see §1.3); a missing or unavailable choice is `400`.
- Connections: one SFTP connection is reused per (user, target, account) and closed after 5 idle minutes; at most 4 connections per user, beyond that `429`. Each connection is registered as a `WebSFTP` session and can be closed from session monitoring.
- Host keys: unknown keys are accepted only under `auto_accept`; otherwise `409` with the `SHA256:` fingerprint, asking the user to confirm through the web terminal first. A mismatching known key is also `409`.
- Audit: every change and transfer (but not directory listings) is written to that session's `FileAudit` recording named `web-files` (`origin: "web"`), plus one `target: audit` log entry; see §2.14 for queries.

#### `GET /api/sftp/:target_name/list` — `sftp_list` [OAS]

- Query: `path?: string` (defaults to the login directory).
- Responses: `200 OK` `Json<SftpListing> { path: string, entries: SftpEntry[] }`; `path` is the normalized absolute path, `entries` lists directories first, sorted by name, without `.`/`..`.

#### `POST /api/sftp/:target_name/mkdir` — `sftp_mkdir` [OAS]
#### `POST /api/sftp/:target_name/rename` — `sftp_rename` [OAS]
#### `POST /api/sftp/:target_name/remove` — `sftp_remove` [OAS]

- Body: `{ path }` / `{ from, to }` / `{ path, directory?: bool }` (`directory: true` removes an empty directory).
- Responses: `204`.

#### `GET /api/sftp/:target_name/download` — `api_sftp_download` [raw]

- Query: `path: string`. Streams `application/octet-stream` with `Content-Disposition: attachment` (RFC 5987 filename) and `Content-Length` when known. The actual byte count is audited when the transfer ends.

#### `PUT /api/sftp/:target_name/upload` — `api_sftp_upload` [raw]

- Query: `path: string`, `overwrite?: bool`. The request body is the file content, streamed to the target.
- Responses: `204`; `409` when the file exists and `overwrite=true` is not set; `413` above 1 GiB.

### 1.10 OpenAPI metadata

- `GET /api/openapi.json` — the specification.
- `GET /api/playground` — Stoplight Elements UI.

---

## 2. Admin API (prefix `/admin/api`)

### 2.1 Sessions (`sessions_list.rs`, `sessions_detail.rs`)

#### `GET /admin/api/sessions` — `get_sessions` [OAS]

- Query: `offset?: u64` (default 0), `limit?: u64` (default 100), `active_only?: bool` (default false), `closed_only?: bool` (default false, ended sessions only), `logged_in_only?: bool` (default false), `protocol?: ssh|mysql|postgres|http|rdp|vnc` (protocol family, including the matching web terminals/SFTP; unknown values return nothing), `search?: string` (matches the username or target snapshot, and the session id for a full UUID), `since?: RFC3339` (started at or after), `target_id?: uuid`, `username?: string` (exact match).
- Session rows are written only when authentication succeeds. A connection whose authentication fails creates no session and writes one `auth_login_rejected` audit entry instead (`protocol`, `username`, `target`, `client_ip`, plus `methods` for SSH).
- Responses: `200 OK` `Json<PaginatedResponse<SessionSnapshot>>`.

#### `DELETE /admin/api/sessions` — `close_all_sessions` [OAS]

- Closes every live session in memory and clears the caller's own cookie session.
- Responses: `201 Created`, empty body.

#### `GET /admin/api/sessions/:id` — `get_session` [OAS]

- Responses: `200 OK` `Json<SessionSnapshot>` / `404`.

#### `GET /admin/api/sessions/:id/recordings` — `get_session_recordings` [OAS]

- Responses: `200 OK` `Json<Recording[]>` (newest first).

#### `POST /admin/api/sessions/:id/close` — `close_session` [OAS]

- Responses: `201 Created` empty body / `404` (the session is not live).

#### `POST /admin/api/sessions/:id/terminate` — `terminate_session` [OAS]

- Forced termination: signals the session handle and immediately removes the session from the live registry, marking it ended in the database, so a wedged protocol loop cannot keep it alive. `close` only signals and waits for the protocol loop to exit.
- Responses: `201 Created` empty body / `404`.

#### `DELETE /admin/api/sessions/:id` — `delete_session` [OAS]

- Deletes the session record with its recording files and rows and its log rows; a live session is closed first. A management audit entry is written before anything is deleted.
- Responses: `200` empty body / `404`.

#### `DELETE /admin/api/sessions/closed` — `delete_closed_sessions` [OAS]

- Deletes every ended session with its recordings and log rows; live sessions are untouched. A management audit entry is written before anything is deleted.
- Responses: `200 OK` `Json<number>` (number of sessions deleted).

#### `GET /admin/api/sessions/changes` — `api_get_sessions_changes_stream` [raw]

- Upgrades to a WebSocket (**not** SSE). Each global session broadcast sends an empty `Text("")` frame ("something changed, refetch").

### 2.2 Recordings (`recordings_detail.rs` + raw routes in `lib.rs`)

#### `GET /admin/api/recordings/:id` — `get_recording` [OAS]

- Responses: `200 OK` `Json<Recording>` / `404`.

#### `GET /admin/api/recordings/:id/http-proxy` — `get_http_proxy_recording` [OAS]

- Note: the handler declares no security scheme (no `AnySecurityScheme` parameter).
- Responses: `200 OK` `Json<HttpProxyRecordingItem[]>`; `404` when the recording does not exist or is not `http_proxy`.

#### `GET /admin/api/recordings/:id/cast` — `api_get_recording_cast` [raw]

- Returns an asciinema asciicast v2 stream; `Content-Type: text/plain; charset=utf-8`, one JSON value per line separated by `\n`. The first line is `{"version":2,"width":W,"height":H,"title":<name>,"time":0.0}`; each following line is either a new header (PTY resize) or `[time, "i"|"o"|"e", data]`.
- `404` when the recording is missing or not `terminal`; `500` on file / JSON errors.

#### `GET /admin/api/recordings/:id/stream` — `api_get_recording_stream` [raw]

- Upgrades to a WebSocket. The first text frame is `{ start: true, live: bool }`. When `live`, `{ data: AsciiCast }` frames follow and finally `{ end: true }`; when not live, only the start frame is sent.

#### `GET /admin/api/recordings/:id/tcpdump` — `api_get_recording_tcpdump` [raw]

- `Content-Type: application/octet-stream`, raw pcap bytes.
- `404` when the recording is missing or not `traffic`; `500` on file I/O errors.

#### `GET /admin/api/recordings/:id/desktop` — `api_get_recording_desktop` [raw]

- The stored desktop recording, streamed as it is: one JSON item per line, each with `type` and `time` (seconds). Types: `resize { width, height }`, `png_image { rect, keyframe?, data }`, `jpeg_image { rect, data }`, `copy_rect { dst, src_x, src_y }`, `pointer_input { x, y, buttons }`, `wheel_input { x, y, vertical, delta }` and, only for targets with `record_keystrokes`, `key_input { keysym, down }`, `scancode_input { code, extended, down }`, `clipboard_input { text }`. `rect` is `{ x, y, width, height }`; image `data` is base64.
- `404` when the recording is missing or not `desktop`; `500` on file I/O errors.

### 2.3 Users (`users.rs`)

#### `GET /admin/api/users` — `get_users` [OAS]

- Query: `search?: string` — `LIKE %search%`.
- Responses: `200 OK` `User[]`.

#### `POST /admin/api/users` — `create_user` [OAS]

- Body: `CreateUserRequest { username: string, description?: string }`.
- Responses: `201 Created` `User` / `400` `"name"` (empty username).

#### `GET /admin/api/users/:id` — `get_user` [OAS]

- Responses: `200 OK` `User` / `404`.

#### `PUT /admin/api/users/:id` — `update_user` [OAS]

- Body: `UserDataRequest { username, credential_policy?, description?, rate_limit_bytes_per_second?, allowed_ip_ranges?: string[] }`.
- `allowed_ip_ranges`: IP addresses and CIDR ranges (IPv4 or IPv6) the user may sign in from, use API tokens from and use tickets from, on every listener. `null`, omitted or an empty list lifts the limit (the update replaces the stored list). A malformed entry is answered `400` naming it. The `User` objects of the user endpoints return the list (`null` = anywhere).
- Responses: `200 OK` `User` / `404`.

#### `DELETE /admin/api/users/:id` — `delete_user` [OAS]

- Also deletes the role bindings.
- Responses: `204` / `404`.

#### `GET /admin/api/users/:id/roles` — `get_user_roles` [OAS]
- `200 OK` `UserRole[]` / `404`. `UserRole` is a `Role` plus `expires_at?: datetime` (`null` = never). An expired assignment stays in this list until it is removed or extended; the `roles` names of `GET /admin/api/users` leave it out.

#### `POST /admin/api/users/:id/roles/:role_id` — `add_user_role` [OAS]
- `201 Created` empty body / `409` already bound (also when the existing assignment has expired; extend it with `PUT`). The new assignment never expires.

#### `PUT /admin/api/users/:id/roles/:role_id` — `update_user_role` [OAS]
- Body `UserRoleUpdate { expires_at: datetime | null }`: when the assignment ends; `null` makes it permanent. A future time or `null` revives an expired assignment.
- From `expires_at` on the role grants the user nothing (target access, file transfer, role-scoped command rules, the `admin` role), and within about 15 seconds the sessions it admitted are closed.
- Responses: `200 OK` `UserRole` / `400` `Json<string>` when `expires_at` is not in the future / `404` when the user does not hold the role.

#### `DELETE /admin/api/users/:id/roles/:role_id` — `delete_user_role` [OAS]
- `204` / `404`.

### 2.4 User credential sub-resources

#### Passwords (`password_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/passwords` — `200 OK` `ExistingPasswordCredential[]` (only `{ id }`).
- `POST /admin/api/users/:user_id/credentials/passwords` — Body `{ password: string }` (secret — write-only), `201 Created` `ExistingPasswordCredential`; `400` `Json<string>` when the password breaks the password policy.
- `DELETE /admin/api/users/:user_id/credentials/passwords/:id` — `204` / `404`.

#### Public keys (`public_key_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/public-keys` — `200 OK` `ExistingPublicKeyCredential[]`.
- `POST /admin/api/users/:user_id/credentials/public-keys` — Body `{ label, openssh_public_key }`, `201` `ExistingPublicKeyCredential`.
- `PUT /admin/api/users/:user_id/credentials/public-keys/:id` — same body, `200` / `404`.
- `DELETE /admin/api/users/:user_id/credentials/public-keys/:id` — `204` / `404`.

#### OTP (`otp_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/otp` — `200 OK` `ExistingOtpCredential[]` (`{ id }`).
- `POST /admin/api/users/:user_id/credentials/otp` — Body `{ secret_key: byte[] }` (secret — write-only), `201` `ExistingOtpCredential`.
- `DELETE /admin/api/users/:user_id/credentials/otp/:id` — when the user's last OTP is deleted, the OTP requirement is removed from the policy as well; `204` / `404`.

#### SSO (`sso_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/sso` — `200 OK` `ExistingSsoCredential[]`.
- `POST /admin/api/users/:user_id/credentials/sso` — Body `{ provider?: string | null, email: string }`, `201` `ExistingSsoCredential`.
- `PUT /admin/api/users/:user_id/credentials/sso/:id` — same body, `200` / `404`.
- `DELETE /admin/api/users/:user_id/credentials/sso/:id` — `204` / `404`.

#### Certificates (`certificate_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/certificates` — `200 OK` `ExistingCertificateCredential[]`.
- `POST /admin/api/users/:user_id/credentials/certificates` — Body `{ label, public_key_pem }`, `201` `IssuedCertificateCredential` (with `certificate_pem`, secret — one-time reveal).
- `PATCH /admin/api/users/:user_id/credentials/certificates/:id` — Body `{ label }`, `200` / `404`.
- `DELETE /admin/api/users/:user_id/credentials/certificates/:id` — writes a `CertificateRevocation` row, then deletes the credential; `204` / `404`.

#### API tokens (`api_tokens.rs`)

- `GET /admin/api/users/:user_id/api-tokens` — `200 OK` `ExistingApiToken[]`.
- `POST /admin/api/users/:user_id/api-tokens` — Body `{ label, expiry: date-time }`:
  - `201 Created` `TokenAndSecret` (`secret` — one-time reveal).
  - `400` `"expiry must be in the future"` / `"label is required"`.
- `DELETE /admin/api/users/:user_id/api-tokens/:id` — `204` / `404`.

### 2.5 Targets (`targets.rs`)

#### `GET /admin/api/targets` — `get_targets` [OAS]

- Query: `search?: string`, `group_id?: uuid`.
- Responses: `200 OK` `Target[]`. Targets bound to accounts have their inline credentials cleared entirely; targets without bound accounts keep the username and auth method and only have the secret fields cleared. `accounts` is populated, `allow_roles` holds the bound role ids (strings).

#### `POST /admin/api/targets` — `create_target` [OAS]

- Body: `TargetDataRequest`:
  - `name: string` (non-empty after trimming; surrounding whitespace is removed, as it is from the host or URL in `options`)
  - `description?: string`
  - `options: TargetOptions`
  - `accounts?: TargetAccountBinding[]` (`{ account_id: i32, role: "primary"|"fallback"|"readonly" }`; a non-empty list switches to account mode and clears inline credentials; an empty list `[]` means inline credentials and removes existing bindings; omitting it leaves bindings unchanged)
  - `rate_limit_bytes_per_second?: u32`
  - `group_id?: uuid`
- Responses:
  - `201 Created` `Target`.
  - `400` `"name"` (empty name).
  - `409` `"Name already exists"`.
  - `422` `"accounts cannot be mixed with inline credentials"` / `"SSH public-key auth needs a private key or a bound account"` (no gateway-wide key exists) / `"accounts must include a primary binding"` / `"account {id} not found"` / `"account {id} kind {kind} is not compatible with target kind"`.

#### `GET /admin/api/targets/:id` — `get_target` [OAS] — `200` / `404`.

#### `PUT /admin/api/targets/:id` — `update_target` [OAS]

- Same body as create. The `kind` of `options` must match the stored record.
- In inline mode, a secret field left empty (with the auth method unchanged) keeps the stored secret, so a GET → PUT round trip does not wipe secrets.
- After the update, rate limits are reapplied and the target's DB pool is invalidated.
- Responses: `200` / `400` (kind mismatch, empty body) / `404` / `422` (as for create).

#### `DELETE /admin/api/targets/:id` — `delete_target` [OAS]

- Also deletes role bindings and the stored reachability status; for SSH targets the known-hosts entries for its host:port are removed; the target's DB pool is invalidated.
- Responses: `204` / `404`.

#### `GET /admin/api/targets/:id/known-ssh-host-keys` — `get_ssh_target_known_ssh_host_keys` [OAS]

- Responses: `200 OK` `SSHKnownHost[]` / `400` (not an SSH target) / `404`.

#### `GET /admin/api/targets/:id/upstream-certificate` — `get_target_upstream_certificate` [OAS]

- Performs one TLS handshake with an HTTP target's upstream (10 s timeout), returns its certificate chain and verifies it against the system roots plus the target's `ca_certificate`; untrusted chains are still returned.
- For an RDP target the handshake follows the RDP negotiation (an X.224 connection request asking for TLS); nothing is sent after it, so no credentials leave the gateway. The chain is verified against the system roots and `verify` is the target's `verify_tls`.
- Responses: `200 OK` `{ tls, verify, chain: CertificateInfo[], verify_error, error }` (`tls=false`, `chain=[]` for `http://` upstreams; `error` gives the reason when the connection fails) / `400` (neither an HTTP nor an RDP target) / `404`.
- `CertificateInfo`: `{ subject, issuer, serial, not_before, not_after, subject_alt_names, sha256_fingerprint }`, leaf first.

#### `GET /admin/api/targets/:id/roles` — `get_target_roles` [OAS] — `200` `Role[]` / `404`.
#### `POST /admin/api/targets/:id/roles/:role_id` — `add_target_role` [OAS] — `201` / `409`.
#### `DELETE /admin/api/targets/:id/roles/:role_id` — `delete_target_role` [OAS] — `204` / `404`.

#### `GET /admin/api/targets/:id/role-accounts` — `get_target_role_accounts` [OAS]

- Responses: `200 OK` `{ role_id: uuid, account_id: i32 | null }[]` — the account each bound role signs in with (`null`: default login).

#### `PUT /admin/api/targets/:id/roles/:role_id/account` — `set_target_role_account` [OAS]

- Body: `{ account_id: i32 | null }` (`null` returns the role to the default login).
- Responses: `204` / `400 "The account is not bound to this target"` / `404` (the role is not bound to the target).
- Unbinding an account from the target (`PUT /admin/api/targets/:id` with a new `accounts` list) resets the roles that used it to the default login.

#### `GET /admin/api/targets/status` — `get_target_statuses` [OAS]

- Responses: `200 OK` `TargetStatusInfo[]` — the last reachability check of every target that has been checked: `{ target_id: uuid, reachable: bool, latency_ms: i32 | null, error: string | null, checked_at: datetime }`.

#### `POST /admin/api/targets/check` — `check_targets` [OAS]

- Body: `{ target_ids: uuid[] }` (1 to 200; unknown ids are skipped).
- Opens a TCP connection to each target's host and port (HTTP targets: the URL's host and port, 80/443 by default), 3 s timeout, at most 16 at once. No credentials are used and no session or recording is created. Errors are short reasons such as `connection refused`, `connection timed out`, `host unreachable`, `no address configured`.
- Stores the results (replacing the previous check) and returns them: `200 OK` `TargetStatusInfo[]` / `400` (empty or more than 200 ids).
- Scheduled checks: every minute the gateway checks the targets never checked or last checked longer than `target_check_interval_hours` ago (`PUT /admin/api/parameters`; default 24, `0` turns it off). Nothing runs while the database is locked.

### 2.6 Target groups (`target_groups.rs`)

- `GET /admin/api/target-groups` — `200 OK` `TargetGroup[]` (by name).
- `POST /admin/api/target-groups` — Body `{ name, description?, color?: BootstrapThemeColor }`: `201 Created` `TargetGroup` / `400 "name"` / `409 "Name already exists"`.
- `GET /admin/api/target-groups/:id` — `200` / `404`.
- `PUT /admin/api/target-groups/:id` — same body as create; a duplicate name returns `400`; `200` / `400` / `404`.
- `DELETE /admin/api/target-groups/:id` — sets `group_id` to NULL on targets in the group, then deletes it; `204` / `404`.

### 2.7 Roles (`roles.rs`)

- `GET /admin/api/roles` — Query `search?`; `200` `Role[]`.
- `POST /admin/api/roles` — Body `{ name, description?, allow_file_transfer?, allow_clipboard? }` (`allow_file_transfer` defaults to `true`, `allow_clipboard` to `false`); `201` `Role` / `400 "name"`.
- `GET /admin/api/role/:id` — `200` / `404`.
- `PUT /admin/api/role/:id` — same body as create; omitting `allow_file_transfer` or `allow_clipboard` keeps it unchanged; the built-in admin role cannot be changed; `200` / `403` / `404`.
- `DELETE /admin/api/role/:id` — the built-in admin role cannot be deleted; `204` / `403` / `404`.
- `GET /admin/api/role/:id/targets` — `200` `Target[]` / `404`.
- `GET /admin/api/role/:id/users` — `200` `User[]` / `404`.

### 2.8 Shared accounts (`accounts.rs`)

#### `GET /admin/api/accounts` — `get_accounts` [OAS]

- Query:
  - `kind?: string`
  - `tag?: string` — substring match of `"<tag>"` against the serialized JSON tags
  - `q?: string` — substring of `name` or `description`
  - `page?: u64` (default 1, clamped ≥ 1)
  - `page_size?: u64` (default 100, clamped to 1..=500)
- Responses: `200 OK` `AccountSummary[]` (no total / offset wrapper).

#### `POST /admin/api/accounts` — `create_account` [OAS]

- Body: `AccountCreate { kind, name, description?, credentials: object, tags?, clone_from? }`.
- `clone_from` is the id of an account of the same kind: a secret left blank in `credentials` takes the value stored there, so an account that shares a key or password with another one is created without the secret passing through the caller. A browser session confirms every clone with `confirmation.password` or `confirmation.otp`; the step-up window that covers other account writes does not apply (`400 "confirmation is required"`). Confirmations are throttled per source account. The audit entry names the source.
- Responses:
  - `201 Created` `AccountSummary`.
  - `400` `"name is required"`.
  - `409` `"name already exists"`.
  - `422` `"the account to clone does not exist"` / `"the account to clone is of another kind"` / `"credentials must be a JSON object"` / `"credentials kind \"X\" does not match account kind \"Y\""` / `"invalid credentials for kind \"X\": ..."`.

#### `GET /admin/api/accounts/:id` — `get_account` [OAS]

- Responses:
  - `200 OK` `AccountDetail` (`AccountSummary` flattened + `credentials_schema: { kind, fields: { [name]: { present, sensitive } } }`; plaintext secrets are not returned).
  - `404` / `422` (stored credentials cannot be deserialized).

#### `PUT /admin/api/accounts/:id` — `update_account` [OAS]

- Body: `AccountUpdate { name?, description?, credentials?, tags?, rotation_due_at?, clear_rotation_due_at? }`, each field independently optional; `credentials` must match the existing `kind`; `clear_rotation_due_at: true` clears the rotation date.
- Responses: `200` `AccountSummary` / `400 "name is required"` / `404` / `409 "name already exists"` / `422` (credential validation error).

#### `DELETE /admin/api/accounts/:id` — `delete_account` [OAS]

- Responses:
  - `204` deleted.
  - `404`.
  - `409` `AccountDeleteConflict { error: "account_in_use", reference_count: u32, references: AccountReference[] }`.

#### `GET /admin/api/accounts/step-up` — `get_account_step_up` [OAS]

- The step-up confirmation window of the current browser session.
- Responses: `200 OK` `{ valid_until: date-time | null }`; `null` means the next sensitive action needs confirmation (always `null` for API-token calls, which never need confirmation).

#### `POST /admin/api/accounts/:id/reveal` — `reveal_account` [OAS]

- Summary: returns the plaintext `credentials` after confirming the caller's identity and writes an audit entry (`account.credentials.reveal`, with actor, reason and confirmation factor). Only callers with a username (the shared admin token gets `401`). Rate limited to 10 per minute per caller and 5 per minute per caller + account; an OTP confirmation can be used only once per user within 120 seconds.
- Request: `RevealConfirmation { reason?: string, password?: string, otp?: string }`; `reason` is optional and at most 500 characters; exactly one of `password` and `otp` (6 digits) must be given.
- Responses:
  - `200 OK` `AccountReveal { credentials: AccountCredentials }` (all secrets — one-time reveal), with `Cache-Control: no-store`.
  - `400` the body violates the constraints above.
  - `401` no username, failed confirmation, or OTP reuse.
  - `429` rate limit exceeded.
  - `404` / `422` (stored credentials cannot be parsed).

#### `GET /admin/api/accounts/:id/references` — `get_account_references` [OAS]

- Responses: `200 OK` `AccountReference[]` / `404`.

### 2.9 Tickets (`tickets_list.rs`, `tickets_detail.rs`)

#### `GET /admin/api/tickets` — `get_tickets` [OAS]

- Responses: `200 OK` `Json<Ticket[]>` (`Ticket.secret` is `#[serde(skip)]` and never returned).

#### `POST /admin/api/tickets` — `create_ticket` [OAS]

- Body: `CreateTicketRequest { username, target_name, expiry?: date-time, number_of_uses?: i16, description? }`.
- Responses:
  - `201 Created` `TicketAndSecret { ticket: Ticket, secret: string }` (`secret` — one-time reveal).
  - `400` `Json<string>`: an empty or unknown `username` / `target_name`, a user without a role on the target, an `expiry` that is not in the future, or a `number_of_uses` below 1.

#### `DELETE /admin/api/tickets/:id` — `delete_ticket` [OAS] — `204` / `404`.

#### `POST /admin/api/tickets/:id/rotate` — `rotate_ticket` [OAS]

- Summary: replace the secret of any ticket; same effect as `rotate_my_ticket`.
- Responses: `200 OK` `TicketAndSecret` / `404`.

Sessions opened with a ticket carry its id: `SessionSnapshot.ticket_id` and `ManagementSession.ticket_id`. `GET /admin/api/sessions` accepts `ticket_id=<uuid>` (sessions of one ticket) and `via_ticket=true|false`. Deleting a ticket clears the id on its past sessions.

### 2.10 SSH host keys and probing (`ssh_keys.rs`, `known_hosts_list.rs`, `known_hosts_detail.rs`, `ssh_connection_test.rs`)

- `GET /admin/api/ssh/keys` — `200 OK` `Json<StoredSSHKey[]>` (`{ id, algorithm, public_key_openssh, fingerprint, created }`). The stored host keys; private parts are never returned. Keys for authenticating to SSH targets belong to `ssh-key` accounts (§6.7) or a target's inline `private_key_pem`.
- `POST /admin/api/ssh/keys/generate` — generates Ed25519 and RSA host keys unless host keys exist and starts the SSH listener; `200 OK` `Json<StoredSSHKey[]>`.
- `POST /admin/api/ssh/keys/import` — Body `ImportSSHKeyRequest { private_key_pem, passphrase? }` (OpenSSH or PKCS#8 PEM); replaces the stored host key with the same algorithm, starts the SSH listener and stores the key decrypted (protected by database encryption when enabled); `200 OK` `Json<StoredSSHKey>` / `400` `Json<string>` (key cannot be parsed or decrypted).
- `GET /admin/api/tls/certificates` — `200 OK` `Json<ListenerCertificate[]>` (`{ listener: "admin" | "http" | "mysql" | "postgres", chain: CertificateInfo[], created, acme: { domains, last_attempt, last_success, last_error } | null }`), one entry per listener; `admin` is omitted when the admin listener serves plain HTTP, and `chain` is empty until a listener has a certificate. The admin certificate is read from its files, the others from the database. Private keys are never returned.
- `POST /admin/api/tls/certificates/:listener/generate` — replaces the listener's certificate with a new self-signed one for `external_host` and `localhost` and stops ACME for it; `200 OK` `Json<ListenerCertificate>` / `400` (admin listener without TLS).
- `PUT /admin/api/tls/certificates/:listener` — Body `ImportTLSCertificateRequest { certificate_pem, private_key_pem }` (PEM chain, leaf first, and its unencrypted key); stops ACME for the listener; `200 OK` `Json<ListenerCertificate>` / `400` `Json<string>` (unparsable PEM or a key that does not match the leaf). The admin pair is written to its files.
- `PUT /admin/api/tls/certificates/:listener/acme` — Body `EnableAcmeRequest { domains: string[] }` (`*.example.com` for a wildcard); stores the domains and issues a certificate now through DNS-01; `200 OK` `Json<ListenerCertificate>` / `400` `Json<string>` (no ACME settings, no domains, or the issuance error, which is also recorded in `acme.last_error`). A background task renews ACME certificates with under 30 days left, or whose names differ from the domains, every 12 hours; a failed attempt is not retried automatically for an hour.
- `DELETE /admin/api/tls/certificates/:listener/acme` — stops ACME for the listener and keeps its current certificate; `204`.
- `GET /admin/api/tls/acme` — `200 OK` `Json<AcmeSettingsResponse>` (`{ configured, directory_url, contact_email, ca_certificate_pem, dns_provider: "httpreq" | "acme-dns", dns_endpoint, dns_username, dns_password_set, dns_subdomain, propagation_delay_secs }`); defaults (Let's Encrypt, httpreq) with `configured: false` until saved. The DNS password is never returned.
- `PUT /admin/api/tls/acme` — Body `UpdateAcmeSettingsRequest` (same fields, `dns_password` instead of `dns_password_set`; omit it to keep the stored one); `200 OK` / `400` `Json<string>` (non-https directory, invalid endpoint, missing password or acme-dns subdomain, delay outside 0–600 s, invalid CA PEM). Changing the directory or contact registers a new ACME account on the next issuance. httpreq: `POST <endpoint>/present` and `/cleanup` with `{ fqdn: "_acme-challenge.<domain>.", value }` and HTTP Basic auth; acme-dns: `POST <endpoint>/update` with `X-Api-User`/`X-Api-Key` and `{ subdomain, txt }`.
- `POST /admin/api/ssh/known-hosts` — Body `AddSshKnownHostRequest { host, port: i32, key_type, key_base64 }`; `200 OK` `Json<SSHKnownHost>` (trusting the same host, port and key again returns the existing entry); `400` `Json<String>` when the key is not a valid OpenSSH public key. The Known hosts page and an SSH target's Security tab add keys through it ("Add host key").
- `GET /admin/api/ssh/known-hosts` — `200 OK` `Json<SSHKnownHost[]>`.
- `DELETE /admin/api/ssh/known-hosts/:id` — `204` / `404`.
- `POST /admin/api/ssh/check-host-key` — Body `{ host: string, port: u16 }`; `200 OK` `{ remote_key_type, remote_key_base64, fingerprint }` (`fingerprint` is `SHA256:…` as `ssh-keygen -lf` prints it) / `500 PlainText<string>` (human-readable error chain). Reads the host key without signing in; the "Fetch from host" button of the Add host key dialog.

### 2.11 Logs and parameters (`logs.rs`, `parameters.rs`)

#### `POST /admin/api/logs` — `get_logs` [OAS]

- Body: `GetLogsRequest`:
  - `before?: date-time`, `after?: date-time` (with `after`, results are in ascending time order)
  - `limit?: u64` (default 100)
  - `session_id?: uuid`
  - `username?: string` — matches the log row's `username` column
  - `search?: string` — substring of `text` / `username` / `values`
  - `target_name?: string` — matches the session's `target_snapshot.name`
- Responses: `200 OK` `Json<AuditLogEntry[]>`: `id`, `text`, `values`, `timestamp`, `session_id`, `username`, plus `session` — the context of the proxy session the entry belongs to (`username`, `target`, `protocol`, `client_address`, `started`, `ended`), or `null` when that session is gone.
- SSH host key events (`Host key is unknown`, `Host key accepted and trusted`, `Host key rejected`, `Host key does not match the trusted key`) carry `host`, `port`, `key_type` and the `SHA256:` `fingerprint` of the received key; the mismatch event also has `known_key_type`.
- Contains session-plane audit events only; management actions are in `/admin/api/management-audit`.

#### `POST /admin/api/management-audit` — `get_management_audit` [OAS]

- Body: same as `GetLogsRequest` (a non-empty `target_name` returns an empty array).
- Responses: `200 OK` `Json<AuditLogEntry[]>` (`session` is always `null`) from the separate `management_audit` table: a `requested` and a `completed` entry for each identified management write (`values.event = "management.action"`), plus `session.delete` and `account.credentials.reveal` events.
- This endpoint and `/admin/api/logs` are read-only queries; although they use POST, they are not recorded by the management audit.

#### `GET /admin/api/parameters` — `get_parameters` [OAS]

- Responses: `200 OK` `Json<ParameterValues>`:
  - `allow_own_credential_management: bool`
  - `rate_limit_bytes_per_second?: u32` (`null` = unlimited)
  - `ssh_client_auth_publickey: bool`, `ssh_client_auth_password: bool`, `ssh_client_auth_keyboard_interactive: bool`
  - `minimize_password_login: bool`
  - `sql_console_rate_limit_per_user?: u32`, `sql_console_rate_limit_per_target?: u32`
  - `terminal_watermark_enabled: bool`
  - `site_title?: string` (`null` = the built-in title "Gated")
  - `target_check_interval_hours: u32` (hours between automatic target reachability checks, `0` = off; default 24)
  - `max_api_token_duration_seconds?: u32` (`null` = no limit)
  - `password_policy: PasswordPolicy` `{ min_length: u32, require_uppercase, require_lowercase, require_digits, require_special: bool }` (default: no requirement)
  - `mfa_required: bool` (default `false`)
  - `login_protection: LoginProtectionParameters` (durations in seconds): `enabled: bool` (default `true`), `ip_max_attempts: u32` (20), `ip_window_seconds: u32` (900), `ip_block_seconds: u32` (1800), `ip_max_block_seconds: u32` (86400), `user_max_attempts: u32` (10), `user_window_seconds: u32` (3600), `user_lockout_seconds: u32` (3600; `0` = until an administrator lifts the lockout)

#### `PUT /admin/api/parameters` — `update_parameters` [OAS]

- Body `ParameterUpdate`:
  - Required: `allow_own_credential_management`
  - Always written: `rate_limit_bytes_per_second?`, `sql_console_rate_limit_per_user?`, `sql_console_rate_limit_per_target?` (`null` clears)
  - Partial (omitted = keep the old value): `ssh_client_auth_publickey?`, `ssh_client_auth_password?`, `ssh_client_auth_keyboard_interactive?`, `minimize_password_login?`, `terminal_watermark_enabled?`
  - `site_title?: string`: omitted keeps the old value; empty after trimming clears it (back to "Gated"); at most 64 characters, no control characters.
  - `target_check_interval_hours?: u32`: 0 to 168; omitted keeps the old value.
  - `max_api_token_duration_seconds?: u32`: longest lifetime of a token a user creates through `POST /api/profile/api-tokens`; `0` lifts the limit, omitted keeps the old value. Tokens created through `/admin/api/users/:user_id/api-tokens` are not limited.
  - `password_policy?: PasswordPolicy`: omitted keeps the old rules; `min_length` 0 to 128. The rules apply to passwords set afterwards through the admin and profile APIs; existing passwords are not checked again, and the host commands (`setup`, `create-user`, `recover-access`) are not bound by them.
  - `mfa_required?: bool`: omitted keeps the old value. When on, every user must enroll an OTP device before using the gateway (see `docs/architecture/auth.md`, "Required MFA"). It applies to the administrator who turns it on as well.
  - `login_protection?: LoginProtectionParameters`: omitted keeps the old values; when present every field is required. Attempts 1 to 1000; windows 60 to 86400; `ip_block_seconds` 60 to 2592000; `ip_max_block_seconds` from `ip_block_seconds` to 2592000; `user_lockout_seconds` 0 or 60 to 2592000.
- Responses: `201 Created` (variant `Done`), empty body; `400` `Json<string>` (invalid `site_title`, `target_check_interval_hours` or `login_protection` value).

#### Login protection (`login_protection.rs`) [OAS]

- `GET /admin/api/login-protection/ip-blocks` — `200 OK` `Json<IpBlock[]>` `{ ip_address, block_count, blocked_at, expires_at }`: the address blocks in force, newest first.
- `DELETE /admin/api/login-protection/ip-blocks/:ip` — lifts the block and clears the address's failed attempts; `204` / `404`.
- `GET /admin/api/login-protection/user-lockouts` — `200 OK` `Json<UserLockout[]>` `{ username, locked_at, expires_at? }` (`expires_at: null` = until lifted).
- `DELETE /admin/api/login-protection/user-lockouts/:username` — lifts the lockout and clears the user's failed attempts; `204` / `404`.

### 2.12 OpenAPI metadata

- `GET /admin/api/openapi.json`
- `GET /admin/api/playground`

### 2.13 Browser login sessions (`management_sessions.rs`)

Browser login sessions live in the in-memory management session registry, not in the `sessions` table; a restart ends all of them.

#### `GET /admin/api/management-sessions` — `get_management_sessions` [OAS]

- Responses: `200 OK` `ManagementSession[]`: `{ id: uuid, username: string, created: date-time, last_active: date-time, expires: date-time, current: bool }` (`expires` = `last_active` + the session's lifetime), ordered by login time; `current` marks the caller's own session. Sessions that have not finished logging in are not listed.

#### `DELETE /admin/api/management-sessions/:id` — `revoke_management_session` [OAS]

- Responses: `204` revoked, the cookie stops working on its next request; `404` not found.

### 2.14 File operation records (`file_records.rs`)

File operations from native SFTP (`origin: "sftp"`, recording name `sftp`) and the web file manager (`origin: "web"`, recording name `web-files`) are stored as `FileAudit` recordings (JSONL). Native SFTP records `read` / `write` (with byte counts), `remove`, `rename`, `mkdir`, `rmdir`, `symlink`, `setstat`; directory listings and stat are not recorded. Files still open when the channel closes are recorded as failed. When no role allows file transfer, the `sftp` subsystem request is rejected and an audit entry is written.

#### `GET /admin/api/file-records` — `get_file_records` [OAS]

- Query: `session_id? / username? / target_id? / origin? / operation? / from? / to?` (RFC 3339) `/ q?` (case-insensitive path substring) `/ limit?` (default 100) `/ offset?`.
- Responses: `200 OK` `{ items: FileRecord[], total, offset, limit }`, newest first; `400` on malformed times. `FileRecord { timestamp, session_id, target, target_id?, user_id?, username?, origin, operation, path, new_path?, bytes?, success, error? }`.

### 2.15 Update and restart (`system.rs`)

Talks to the supervisor through lode's `$LODE_DIR/state.json` (`crates/gated-core/src/lode.rs`): reads the state lode writes and writes `check_nonce` / `target` / `restart_nonce` requests (read-modify-write under `state.json.lock`, keeping lode's fields). The process counts as supervised when the `LODE_DIR` and `LODE_INSTANCE` environment variables are set; otherwise every write returns `409`.

#### `GET /admin/api/system/update` — `get_update_status` [OAS]

- Response 200: `UpdateStatus { supervised, instance?, current?, last_good?, available?, status?, last_check?, last_error?, checked_nonce, check_error?, lode? }`. `last_good` is the last version that started successfully; `lode` is `{ version, commit?, features[] }` of the supervising lode (lode 0.3.0+). With `supervised = false` the other fields are empty. `instance` changes on every start, which the UI uses to detect a finished restart.

#### `POST /admin/api/system/update/check` — `check_for_update` [OAS]

- Increments `check_nonce`. Response `202` `{ nonce }`: the check is done once `checked_nonce` reaches `nonce`; `check_error` holds the failure reason, otherwise `available` is the available version (none = up to date); `409` when not supervised.

#### `POST /admin/api/system/update` — `apply_update` [OAS]
#### `POST /admin/api/system/restart` — `restart_gateway` [OAS]

- Body `LifecycleRequest { version?, password?, otp?, reason? }`; `version` is only used for updates and defaults to `available`. Browser sessions need a step-up confirmation (as for shared accounts; not needed again within the 15-minute sliding window); API tokens need none.
- An update writes `target`, a restart increments `restart_nonce`; each writes a `system.update` / `system.restart` management audit entry.
- Responses: `202`; `400` confirmation required or no update available; `401` confirmation failed; `409` not supervised; `429` too many confirmation attempts.

### 2.16 Command control (`command_acl.rs`, `command_review.rs`, `command_records.rs`)

Off by default: with no rules everything is allowed. See `docs/design/command-control.md`.

#### `GET /admin/api/command-acl-rules` — `get_command_acl_rules` [OAS]

- Responses: `200 OK` `CommandAclRule[]`.

#### `POST /admin/api/command-acl-rules` — `create_command_acl_rule` [OAS]
#### `PUT /admin/api/command-acl-rule/:id` — `update_command_acl_rule` [OAS]

- Body `CommandAclRuleRequest { name, enabled? (default true), priority (lower is evaluated first), protocol: ssh|mysql|postgres|any, match_type: regex|keyword, pattern, action: allow|deny|review, target_id? (null = all targets), role_id? (null = all roles), description? }`.
- Responses: `201` on create and `200` on update with the `CommandAclRule`; `400` `Json<string>` (empty required field, invalid enum value or a regex that does not compile); `404` on update.

#### `GET /admin/api/command-acl-rule/:id` — `get_command_acl_rule` [OAS]
#### `DELETE /admin/api/command-acl-rule/:id` — `delete_command_acl_rule` [OAS]

- Responses: `200 OK` `CommandAclRule` / `204` deleted / `404`.

#### `GET /admin/api/command-reviews` — `get_command_reviews` [OAS]

- Commands waiting for approval (the SSH session pauses when an `action=review` rule matches).
- Responses: `200 OK` `CommandReviewItem[]`: `{ id, session_id?, user_id?, username?, target_id?, target_name, origin, command, acl_rule_id?, acl_rule_name?, requested_at }`.

#### `POST /admin/api/command-review/:id/approve` — `approve_command_review` [OAS]
#### `POST /admin/api/command-review/:id/reject` — `reject_command_review` [OAS]

- Allows or rejects the command; the paused session continues right away.
- Responses: `200` / `404` (already decided, timed out, or unknown).

#### `GET /admin/api/command-records` — `get_command_records` [OAS]

- Merges the shell command audit and the SQL audit. Query: `session_id? / user_id? / username? / target_id? / source?` (`shell`|`sql`) `/ from? / to?` (RFC 3339) `/ q?` (case-insensitive command substring) `/ limit?` (default 100) `/ offset?`.
- Responses: `200 OK` `{ items: CommandRecord[], total, offset, limit }`, newest first; shell records carry `origin`, `acl_action`, `acl_rule_id`, `acl_rule_name`, `outcome`, SQL records carry `success`, `error`. `400` on malformed times.

---

## 3. Encryption / unlock (prefix `/api/admin/encryption`)

Non-OpenAPI routes handled directly by `crates/gated-admin/src/http_service/api/encryption.rs`; they are also served by the minimal pre-unlock HTTP server. `/init` and `/unlock` share one `governor` rate limiter per client IP: **5 per minute**. Over the limit the response is `429 Too Many Requests` with `{ "code": "rate_limited", "message": "Too many attempts", "retry_after": 60 }`.

#### `GET /api/admin/encryption/lock-status` — `lock_status`

- Auth: none.
- Response 200: `{ status: "disabled" | "uninitialized" | "locked" | "unlocked" | "error", db_ready: bool, retry_after: null }`.

#### `GET /api/admin/encryption/status` — same as `lock-status` (registered alias)

#### `POST /api/admin/encryption/init` — `init`

- Auth: the bootstrap token (one-time, generated at startup, printed on the console or written to the data directory); rate limited per IP. While the database has no users the token stays valid for first-run setup (§3.1).
- Body: `{ bootstrap_token: string, master_password: string }`.
- Responses:
  - `201` `{ "status": "unlocked", "plaintext_backup": string | null }`. When an existing plaintext SQLite database was migrated, `plaintext_backup` is the path of the unencrypted copy kept on the server (an `encryption_plaintext_backup_retained` audit entry is written too); delete it by hand once verified.
  - `409` `encryption_disabled` / `already_initialized` / `database_detection_failed` / `database_not_plaintext` / `init_failed`.
  - `403` `forbidden` (token mismatch or no token on the server).
  - `401` `unauthorized` (opening the encrypted DB failed after setting the DEK; the runtime is back to locked and the DB closed).
  - `429` `rate_limited` (`retry_after: 60`).

#### `POST /api/admin/encryption/unlock` — `unlock`

- Auth: the master password only; rate limited per IP.
- Body: `{ master_password: string }`.
- Responses:
  - `200` `{ "status": "unlocked" }`.
  - `409` `encryption_disabled` / `invalid_state`.
  - `401` `unauthorized` (wrong password, or opening the DB failed after unlocking).
  - `429` `rate_limited`.

#### `POST /api/admin/encryption/lock` — `lock`

- Auth: admin. `401`/`403` return an empty body.
- Responses: `200` `{ "status": "locked" }` / `409` `encryption_disabled` / `invalid_state` / `401` / `403`.

#### `POST /api/admin/encryption/rekey-master` — `rekey_master`

- Auth: admin.
- Body: `{ old_password: string, new_password: string }`.
- Responses:
  - `200` `{ "status": "unlocked" }`.
  - `409` `encryption_disabled` / `invalid_state`.
  - `401` `unauthorized` (wrong old password) / `401`/`403` (missing or non-admin authorization).

### 3.1 First-run setup (prefix `/api/admin/setup`)

Not OpenAPI routes; handled by `crates/gated-admin/src/http_service/api/setup.rs`. Available once the database is open (after unlock when encryption is on). Setup registers the first admin account; it is refused once any user exists. SSH keys are generated or imported separately (§2.10).

#### `GET /api/admin/setup/status`

- Auth: none.
- Response 200: `{ needs_setup: bool }` (`true` while the database has no users); `423` `db_locked` while the database is closed.

#### `POST /api/admin/setup/init`

- Auth: the bootstrap token in the body, or the `--enable-admin-token` token in `X-Gated-Token`. Rate limited per IP (5 per minute).
- Body: `{ bootstrap_token?: string, username: string, password: string }`.
- Responses:
  - `201` `{ "status": "ok" }`: the user exists with the built-in admin role and the bootstrap token is deleted.
  - `409` `already_initialized` (a user exists).
  - `403` `forbidden` (no valid token).
  - `400` `invalid_request` (empty username or password).
  - `423` `db_locked`, `429` `rate_limited`.

---

## 4. Observability / health (separate listener; mounted only when `metrics.enable = true`)

#### `GET /metrics` — `metrics_endpoint`

- No authentication (rely on the loopback binding / network policy).
- `200 OK` Prometheus text exposition format (`Content-Type: text/plain; version=0.0.4`).

#### `GET /healthz` — `healthz_endpoint`

- No authentication; also mounted on the main HTTP port and on the minimal pre-unlock HTTP server.
- `200 OK` with the text `ok`.

#### `GET /readyz` — `readyz_endpoint`

- Summary: runs `deep_check` (`skip_lookups: true`, so SSO probes are skipped) with a 1500 ms outer timeout.
- Status: `ok`/`warn` → `200`; `fail` → `503`.
- Body — `DeepHealthReport`:

  ```json
  {
    "status": "ok" | "warn" | "fail",
    "generated_at": "<RFC3339 UTC>",
    "checks": [
      { "name": "<id>", "status": "ok" | "warn" | "fail", "message": "<optional>" }
    ]
  }
  ```

  Built-in checks:
  - `db.ping` — `SELECT 1` within 700 ms.
  - `db.migrations` — 700 ms; pending migrations → `fail` with the message `"<N> pending migration(s): <names>"`.
  - `db.tx_roundtrip` — `BEGIN` + `COMMIT` within 700 ms.
  - `tls.cert` — parses `admin.certificate`; ok when `admin.tls = false` (`"HTTPS disabled — no cert to check"`). `< 7 days` → warn; expired / unreadable / unparseable → fail; otherwise ok (`"valid for <N> day(s)"`).
  - `deep_check` — a single synthesized fail, only when the outer timeout fires, with the message `"deep check exceeded 1500ms guard"`.

---

## 5. Static assets / SPA

- `/ui/*` — the embedded frontend (`gated-web` assets).
- `/` — top-level catchall (pre-login pages, error pages and so on).

---

## 6. Shared schemas

### 6.1 Authentication

#### `AuthStateDescription`

```
{
  id: string,                              // AuthState uuid
  protocol: string,                        // "HTTP" | "SSH" | "MySQL" | "PostgreSQL" | "Kubernetes"
  address: string | null,                  // source IP, if known
  started: date-time,
  state: ApiAuthState,
  identification_string: string            // 4 upper-case hex chars, the browser-approval confirmation code
}
```

#### `ApiAuthState`

`NotStarted | Failed | PasswordNeeded | OtpNeeded | SsoNeeded | WebUserApprovalNeeded | PublicKeyNeeded | Success`.

Selection order `PREFERRED_NEED_CRED_ORDER`: `PublicKey, Password, Totp, Sso, WebUserApproval`.

#### `LoginRequest` / `LoginFailureResponse` / `OtpLoginRequest`

- `LoginRequest { username: string, password: string }`
- `LoginFailureResponse { state: ApiAuthState }`
- `OtpLoginRequest { otp: string }`

#### `SsoProviderDescription` / `StartSsoResponseParams` / `StartSloResponseParams` / `ReturnToSsoFormData`

- `SsoProviderDescription { name: string, label: string, kind: "Google" | "Apple" | "Azure" | "Custom" }`
- `StartSsoResponseParams { url: string }`, `StartSloResponseParams { url: string }`
- `ReturnToSsoFormData { code?: string }`

#### Session cookie

Name `gated-http-session`. `Secure` = `admin.tls`; `Max-Age` = `admin.cookie_max_age`, re-sent while the session is used; `Domain` is `admin.cookie_domain` or the derived `.<external_host>`, stripped automatically by `CookieHostMiddleware` for localhost / bare IPs.

### 6.2 Instance / targets

#### `Info` / `PortsInfo` / `SetupState`

```
Info {
  version: string | null,                  // gated_version(); null without authentication
  username: string | null,
  admin: bool,
  selected_target: string | null,
  external_host: string | null,
  ports: PortsInfo,
  minimize_password_login: bool,
  authorized_via_ticket: bool,
  authorized_via_sso_with_single_logout: bool,
  own_credential_management_allowed: bool,
  setup_state: SetupState | null
}
PortsInfo { ssh: u16|null, http: u16|null, mysql: u16|null, postgres: u16|null, kubernetes: u16|null }
SetupState { has_targets: bool, has_users: bool }
```

#### `TargetSnapshot` / `GroupInfo`

```
TargetSnapshot {
  name: string,
  description: string,
  kind: "http" | "mysql" | "ssh" | "postgres",
  group: GroupInfo | null,
  default_database_name: string | null
}
GroupInfo { id: uuid, name: string, color: BootstrapThemeColor | null }
```

`BootstrapThemeColor` ∈ `"primary" | "secondary" | "success" | "danger" | "warning" | "info" | "light" | "dark"`.

### 6.3 Users and roles

#### `User`

```
{
  id: uuid,
  username: string,
  description: string,
  require?: UserRequireCredentialsPolicy,  // serde name "require"; the Rust field is credential_policy
  rate_limit_bytes_per_second: number | null
}
```

#### `UserRequireCredentialsPolicy`

Every protocol field is `Option<Vec<CredentialKind>>` and absent when unset:

```
{ http?: CredentialKind[], kubernetes?: CredentialKind[], ssh?: CredentialKind[],
  mysql?: CredentialKind[], postgres?: CredentialKind[] }
```

`CredentialKind` serialized values (lowercase): `"password" | "publickey" | "certificate" | "otp" | "sso" | "web"`.

#### `Role`

`{ id: uuid, name: string, description: string, allow_file_transfer: bool, allow_clipboard: bool }`. `allow_file_transfer` controls native SFTP and the web file manager on the targets the role grants; it does not affect terminals. `allow_clipboard` (default `false`) opens the clipboard of RDP and VNC desktops, in both directions, on the targets the role grants.

### 6.4 Credentials

```
ExistingPasswordCredential       { id: uuid }
NewPasswordCredential            { password: string }                               // secret — write-only

ExistingPublicKeyCredential      { id, label, date_added?, last_used?,
                                   openssh_public_key, fingerprint? }
NewPublicKeyCredential           { label: string, openssh_public_key: string }

ExistingOtpCredential            { id: uuid }
NewOtpCredential                 { secret_key: byte[] }                             // admin API only; secret — write-only
ConfirmOtpCredential             { otp: string }                                    // confirms the user's two-step enrollment

ExistingSsoCredential            { id: uuid, provider: string | null, email: string }
NewSsoCredential                 { provider?: string | null, email: string }

ExistingCertificateCredential    { id, label, date_added?, last_used?, fingerprint } // sha256 hex
IssueCertificateCredentialRequest{ label: string, public_key_pem: string }
IssuedCertificateCredential      { credential: ExistingCertificateCredential,
                                   certificate_pem: string }                        // secret — one-time reveal
UpdateCertificateCredential      { label: string }
```

Note: the user-side `ExistingPublicKeyCredential` also carries the SHA256 `fingerprint` (empty when the stored key does not parse); the admin API returns the version without it.

#### API tokens

```
ExistingApiToken { id: uuid, user_id?: uuid, label, created: date-time, expiry: date-time }
NewApiToken      { label: string, expiry: date-time }
TokenAndSecret   { token: ExistingApiToken, secret: string }                        // secret — one-time reveal
```

### 6.5 Tickets

```
Ticket {                                  // admin view; the secret field is not serialized
  id: uuid, username, description, target,
  uses_left?: int16, expiry?: date-time, created: date-time
}
CreateTicketRequest { username, target_name, expiry?, number_of_uses?: i16, description? }
TicketAndSecret     { ticket: Ticket, secret: string }                              // secret — one-time reveal

ExistingProfileTicket  { id, target, description, uses_left?, expiry?, created }
NewProfileTicket       { target_name, expiry?, number_of_uses?: i16, description? }
ProfileTicketAndSecret { ticket: ExistingProfileTicket, secret: string }            // secret — one-time reveal
```

### 6.6 Targets

#### `Target` (admin list / detail)

```
{
  id: uuid,
  name: string,
  description: string,
  allow_roles: string[],
  kind: "ssh" | "http" | "mysql" | "postgres",
  ...variant-fields-flattened,
  accounts: TargetAccountMetadata[],
  rate_limit_bytes_per_second: u32 | null,
  group_id: uuid | null
}
```

`TargetOptions` variants (flattened into the outer object by `kind`):

- `ssh` — `TargetSSHOptions { host, port: u16=22, username="root", allow_insecure_algos?: bool, auth: SSHTargetAuth }`
- `http` — `TargetHttpOptions { url, tls: Tls, ca_certificate?: secret, upstream_auth: UpstreamAuth, flavor: "generic" | "kubernetes" }`
- `mysql` — `TargetMySqlOptions { host, port: u16=3306, username="root", password?: secret, tls, default_database_name?, readonly: bool }`
- `postgres` — `TargetPostgresOptions { host, port, username, password?: secret, tls, idle_timeout?, default_database_name?, readonly }`
- `rdp` — `TargetRdpOptions { host, port: u16=3389, username, domain?, password?: secret, verify_tls: bool=true, record_keystrokes: bool=false }`
- `vnc` — `TargetVncOptions { host, port: u16=5900, password?: secret, record_keystrokes: bool=false }`

  Desktop targets are opened in the browser only (`GET /api/desktop/:target_name`). `verify_tls` checks the RDP target's certificate against the system roots and its host name. `record_keystrokes` adds key presses and pasted text to the session recording; without it the recording holds the screen and the pointer only.

  `readonly` is enforced on every path. The SQL console accepts a single read statement (`validate_readonly_sql`, lexed with the target engine's quoting and comment rules) and runs it in a `READ ONLY` transaction. The native proxies put the upstream session in read-only transaction mode (`SET SESSION TRANSACTION READ ONLY`, re-applied after `COM_RESET_CONNECTION`, for MySQL/MariaDB; `default_transaction_read_only=on` in the startup options for PostgreSQL) and refuse the statements that would leave it or write despite it: `READ WRITE`, the `*_read_only` variables, `set_config`, `RESET`, `DISCARD`, `DO`, `PREPARE`, `SET GLOBAL`/`PERSIST`, `INTO OUTFILE`/`DUMPFILE`, and server administration statements (MySQL error `1792`, PostgreSQL SQLSTATE `25006`). This is a guard-rail: a server-side function that runs dynamic SQL, or a PostgreSQL function with side effects such as `dblink_exec`, is not stopped. Give the upstream account read-only privileges when a hard guarantee is needed.

```
Tls            { mode: TlsMode, verify: bool }
SSHTargetAuth  { kind: "password", password: secret }
             | { kind: "publickey", private_key_pem?: secret, passphrase?: secret }
UpstreamAuth   { kind: "none" }
             | { kind: "headers", headers: { [name]: secret } }
             | { kind: "bearer_token", token: secret }
             | { kind: "client_certificate", certificate: secret, private_key: secret }
TargetAccountMetadata { account_id: i32, account_name, kind, role: "primary"|"fallback"|"readonly" }
```

Inline secrets are cleared by list/read endpoints (plaintext never leaks); without bound accounts the username and auth method are kept.

#### `TargetGroup`

`{ id: uuid, name, description, color: BootstrapThemeColor | null }`.

#### `SSHKnownHost`

`{ id: uuid, host: string, port: i32, key_type: string, key_base64: string }`.

### 6.7 Shared accounts

```
AccountSummary {
  id: i32, kind, name, description: string | null, tags: string[] | null,
  created_by: uuid | null, created_at, updated_at, last_used_at: date-time | null,
  rotation_due_at: date-time | null, reference_count: u32
}
AccountDetail = AccountSummary + { credentials_schema: { kind, fields: { [name]: { present, sensitive } } } }
AccountReference        { target_id, target_name, target_kind, role }
AccountDeleteConflict   { error: "account_in_use", reference_count: u32, references: AccountReference[] }
AccountReveal           { credentials: AccountCredentials }
```

`AccountCredentials` (discriminator `kind`, kebab-case):

- `ssh-password { username, password: secret }`
- `ssh-key { username, private_key_pem: secret, passphrase?: secret }` — `username` may be empty (or omitted on write): the target's username is used then, falling back to the gated user's. On create/update, `generate: "ed25519" | "rsa"` instead of a key makes the server generate the private key (it never leaves the server); `private_key_pem` must decode with the passphrase (`422` otherwise); line breaks lost when pasting (joined with spaces, one line, indented, CR-only or literal `\n`) are repaired before decoding and storing. `credentials_public` adds the derived `public_key_openssh` and SHA256 `fingerprint`.
- `db-password { engine: "mysql"|"postgres", username, password: secret }`
- `desktop-password { username, domain?, password: secret }` — for `rdp` and `vnc` targets; VNC uses the password only, so `username` may be empty.
- `k8s-token { token: secret, ca_pem?: secret, namespace? }`
- `k8s-client-cert { client_certificate_pem, client_private_key_pem: secret, passphrase?: secret, ca_pem?: secret, namespace? }`
- `http-headers { headers: { name, value: secret, sensitive?: bool }[] }`

Plaintext secrets are returned only by `POST /admin/api/accounts/:id/reveal`.

### 6.8 Sessions and recordings

```
SessionSnapshot {
  id: uuid, username?: string, target?: Target | null,
  started: date-time, ended?: date-time, ticket_id?: uuid, protocol: string
}
Recording {                                // database entity; OAS name "Recording"
  id: uuid, name, started, ended?, session_id,
  kind: "Terminal" | "Traffic" | "HttpProxy" | "SqlAudit" | "CommandAudit" | "FileAudit", metadata: string
}
HttpProxyRecordingItem {
  timestamp, request_method, request_path, request_body: any,
  response_status?: u16, response_body: any
}
AsciiCast =
  Header { version, width, height, title, time }
| Output [ time: number, stream: "i"|"o"|"e", data: string ]
```

### 6.9 SQL console

```
SchemaList   { schemas: string[], default_schema?: string, readonly: bool, kind: "MySql"|"Postgres" }
TableList    { tables: { name, type: string }[] }                                    // Rust kind → "type"
ColumnList   { columns: { name, data_type, nullable, primary_key }[] }
QueryRequest { sql, limit?: i64, console_session_key?: string }
QueryResponse{
  columns: { name, type_name }[], rows: any[][],
  rows_affected: u64 | null, truncated, elapsed_ms: u64, limit: i64,
  statement_kind: "SELECT"|"SHOW"|"EXPLAIN"|"DESCRIBE"|"INSERT"|"UPDATE"|"DELETE"|"CREATE"|"ALTER"|"DROP"|"TRUNCATE"|"OTHER"|"UNKNOWN"
}
ErrorBody    { error: string }                                                       // body of every DbError
```

`DbError` HTTP statuses: `400 / 401 / 403 / 404 / 429 / 500 / 502`. `429` carries a `Retry-After` header.

### 6.10 Terminal WebSocket frames

| Opcode | Direction | Endpoints | Payload |
|---|---|---|---|
| `0x00` `MSG_TERMINAL_DATA` | both | ssh / mysql / postgres | raw bytes |
| `0x01` `MSG_RESIZE` | client → server | ssh (u32) / mysql / postgres (u16) | `{ cols, rows }` |
| `0x02` `MSG_STATUS` | server → client | all | `{ status, message, details? }` (`details` only on `connected`) |
| `0x03` `MSG_HOST_KEY_VERIFY` | both | ssh only | server → client `{ status:"host_key_verify", algorithm, key_base64, fingerprint, host, port }`; client → server `{ accepted: bool }`, 60 s timeout |

### 6.11 Other admin schemas

```
LogEntry         { id, text, values: JsonValue, timestamp, session_id, username? }
ParameterValues  { allow_own_credential_management, rate_limit_bytes_per_second?: u32,
                   ssh_client_auth_publickey, ssh_client_auth_password,
                   ssh_client_auth_keyboard_interactive, minimize_password_login,
                   sql_console_rate_limit_per_user?: u32, sql_console_rate_limit_per_target?: u32,
                   terminal_watermark_enabled, site_title?: string, target_check_interval_hours: u32 }
ParameterUpdate  // as above, but ssh_*, minimize_password_login, terminal_watermark_enabled, site_title and target_check_interval_hours may be omitted (old value kept)
SSHKey           { kind: string, public_key_base64: string }
PaginatedResponse<T> { items: T[], total: u64, offset: u64 }                         // limit is not echoed
```

### 6.12 Health checks

```
DeepHealthReport { status: "ok"|"warn"|"fail", generated_at, checks: DeepHealthCheck[] }
DeepHealthCheck  { name: string, status: "ok"|"warn"|"fail", message?: string }
```

Roll-up: any `fail` → `fail`; otherwise any `warn` → `warn`; otherwise `ok`.

<!-- BEGIN GENERATED OPERATION INDEX: bun run openapi -->

## 7. OpenAPI operation index

Generated by `bun run openapi` from the OpenAPI contracts exported from the Rust sources; do not edit by hand. CI checks it with `bun run openapi --check`. Request and response shapes are defined by `web/scripts/openapi/*.snapshot.json`.

### User API `/api`

| Method | Path | operationId | Summary |
|---|---|---|---|
| DELETE | `/api/auth/state` | `cancel_default_auth` |  |
| DELETE | `/api/profile/api-tokens/:id` | `delete_my_api_token` |  |
| DELETE | `/api/profile/credentials/certificates/:id` | `revoke_my_certificate` |  |
| DELETE | `/api/profile/credentials/otp/:id` | `delete_my_otp` |  |
| DELETE | `/api/profile/credentials/public-keys/:id` | `delete_my_public_key` |  |
| DELETE | `/api/profile/tickets/:id` | `delete_my_ticket` |  |
| GET | `/api/auth/session` | `check_session` | Whether the browser session is still signed in, and for how long without |
| GET | `/api/auth/state/:id` | `get_auth_state` |  |
| GET | `/api/auth/state` | `get_default_auth_state` |  |
| GET | `/api/auth/web-auth-requests` | `get_web_auth_requests` |  |
| GET | `/api/db/columns/:target_name` | `get_db_columns` |  |
| GET | `/api/db/schemas/:target_name` | `get_db_schemas` |  |
| GET | `/api/db/tables/:target_name` | `get_db_tables` |  |
| GET | `/api/info` | `get_info` |  |
| GET | `/api/profile/api-tokens` | `get_my_api_tokens` |  |
| GET | `/api/profile/credentials` | `get_my_credentials` |  |
| GET | `/api/profile/sessions` | `get_my_sessions` | Sessions owned by the calling user, newest first. Management HTTP |
| GET | `/api/profile/tickets` | `get_my_tickets` |  |
| GET | `/api/sftp/:target_name/list` | `sftp_list` |  |
| GET | `/api/sso/logout` | `initiate_sso_logout` |  |
| GET | `/api/sso/providers/:name/start` | `start_sso` |  |
| GET | `/api/sso/providers` | `get_sso_providers` |  |
| GET | `/api/sso/return` | `return_to_sso` |  |
| GET | `/api/targets/:name/accounts` | `get_target_accounts` | Accounts the user must choose between to connect to a target: the |
| GET | `/api/targets` | `get_targets` |  |
| POST | `/api/auth/activity` | `report_activity` | Report user activity so the browser session stays signed in for its |
| POST | `/api/auth/login` | `login` |  |
| POST | `/api/auth/logout` | `logout` |  |
| POST | `/api/auth/otp` | `otpLogin` |  |
| POST | `/api/auth/state/:id/approve` | `approve_auth` |  |
| POST | `/api/auth/state/:id/reject` | `reject_auth` |  |
| POST | `/api/auth/state/continue` | `continue_default_auth` | Finish a login whose remaining factor was granted out of band (web |
| POST | `/api/db/query/:target_name` | `run_db_query` |  |
| POST | `/api/profile/api-tokens` | `create_api_token` |  |
| POST | `/api/profile/credentials/certificates` | `issue_my_certificate` |  |
| POST | `/api/profile/credentials/otp/begin` | `begin_my_otp` | Start OTP enrollment. The server generates the secret, |
| POST | `/api/profile/credentials/otp` | `add_my_otp` | Confirm OTP enrollment. Requires a live code for the |
| POST | `/api/profile/credentials/password` | `change_my_password` |  |
| POST | `/api/profile/credentials/public-keys` | `add_my_public_key` |  |
| POST | `/api/profile/tickets/:id/rotate` | `rotate_my_ticket` |  |
| POST | `/api/profile/tickets` | `create_my_ticket` |  |
| POST | `/api/sftp/:target_name/mkdir` | `sftp_mkdir` |  |
| POST | `/api/sftp/:target_name/remove` | `sftp_remove` |  |
| POST | `/api/sftp/:target_name/rename` | `sftp_rename` |  |
| POST | `/api/sso/return` | `return_to_sso_with_form_data` |  |
| POST | `/api/tickets/claim` | `claim_ticket` | Signs the browser session in with a ticket. The recipient's link keeps |
| PUT | `/api/auth/session-lifetime` | `set_session_lifetime` | Choose how long the caller's browser session stays signed in without |

### Admin API `/admin/api`

| Method | Path | operationId | Summary |
|---|---|---|---|
| DELETE | `/admin/api/accounts/:id` | `delete_account` |  |
| DELETE | `/admin/api/command-acl-rule/:id` | `delete_command_acl_rule` |  |
| DELETE | `/admin/api/login-protection/ip-blocks/:ip` | `delete_ip_block` |  |
| DELETE | `/admin/api/login-protection/user-lockouts/:username` | `delete_user_lockout` |  |
| DELETE | `/admin/api/management-sessions/:id` | `revoke_management_session` |  |
| DELETE | `/admin/api/role/:id` | `delete_role` |  |
| DELETE | `/admin/api/sessions/:id` | `delete_session` | Delete a session record and everything attached to it: its recording |
| DELETE | `/admin/api/sessions/closed` | `delete_closed_sessions` | Delete all ended (historical) session records and their attached |
| DELETE | `/admin/api/sessions` | `close_all_sessions` | Close every live session. Admin-only — the whole `/admin/api` nest is |
| DELETE | `/admin/api/ssh/known-hosts/:id` | `delete_ssh_known_host` |  |
| DELETE | `/admin/api/target-groups/:id` | `delete_target_group` |  |
| DELETE | `/admin/api/targets/:id/roles/:role_id` | `delete_target_role` |  |
| DELETE | `/admin/api/targets/:id` | `delete_target` |  |
| DELETE | `/admin/api/tickets/:id` | `delete_ticket` |  |
| DELETE | `/admin/api/tls/certificates/:listener/acme` | `disable_tls_acme` | Stops ACME issuance and renewal for the listener; its current certificate |
| DELETE | `/admin/api/users/:id/roles/:role_id` | `delete_user_role` |  |
| DELETE | `/admin/api/users/:id` | `delete_user` |  |
| DELETE | `/admin/api/users/:user_id/api-tokens/:id` | `delete_user_api_token` |  |
| DELETE | `/admin/api/users/:user_id/credentials/certificates/:id` | `revoke_certificate_credential` |  |
| DELETE | `/admin/api/users/:user_id/credentials/otp/:id` | `delete_otp_credential` |  |
| DELETE | `/admin/api/users/:user_id/credentials/passwords/:id` | `delete_password_credential` |  |
| DELETE | `/admin/api/users/:user_id/credentials/public-keys/:id` | `delete_public_key_credential` |  |
| DELETE | `/admin/api/users/:user_id/credentials/sso/:id` | `delete_sso_credential` |  |
| GET | `/admin/api/accounts/:id/references` | `get_account_references` |  |
| GET | `/admin/api/accounts/:id` | `get_account` |  |
| GET | `/admin/api/accounts/step-up` | `get_account_step_up` |  |
| GET | `/admin/api/accounts` | `get_accounts` |  |
| GET | `/admin/api/command-acl-rule/:id` | `get_command_acl_rule` |  |
| GET | `/admin/api/command-acl-rules` | `get_command_acl_rules` |  |
| GET | `/admin/api/command-records` | `get_command_records` | List/search command records across the shell and SQL audit streams. |
| GET | `/admin/api/command-reviews` | `get_command_reviews` |  |
| GET | `/admin/api/file-records` | `get_file_records` | List/search file operations, newest first. Filters are AND-combined; |
| GET | `/admin/api/login-protection/ip-blocks` | `get_ip_blocks` |  |
| GET | `/admin/api/login-protection/user-lockouts` | `get_user_lockouts` |  |
| GET | `/admin/api/management-sessions` | `get_management_sessions` |  |
| GET | `/admin/api/parameters` | `get_parameters` |  |
| GET | `/admin/api/recordings/:id/http-proxy` | `get_http_proxy_recording` |  |
| GET | `/admin/api/recordings/:id` | `get_recording` |  |
| GET | `/admin/api/role/:id/targets` | `get_role_targets` |  |
| GET | `/admin/api/role/:id/users` | `get_role_users` |  |
| GET | `/admin/api/role/:id` | `get_role` |  |
| GET | `/admin/api/roles` | `get_roles` |  |
| GET | `/admin/api/sessions/:id/recordings` | `get_session_recordings` |  |
| GET | `/admin/api/sessions/:id` | `get_session` |  |
| GET | `/admin/api/sessions` | `get_sessions` |  |
| GET | `/admin/api/ssh/keys` | `get_ssh_keys` | The gateway's stored SSH host keys (public parts only). |
| GET | `/admin/api/ssh/known-hosts` | `get_ssh_known_hosts` |  |
| GET | `/admin/api/system/update` | `get_update_status` |  |
| GET | `/admin/api/target-groups/:id` | `get_target_group` |  |
| GET | `/admin/api/target-groups` | `list_target_groups` |  |
| GET | `/admin/api/targets/:id/known-ssh-host-keys` | `get_ssh_target_known_ssh_host_keys` |  |
| GET | `/admin/api/targets/:id/role-accounts` | `get_target_role_accounts` |  |
| GET | `/admin/api/targets/:id/roles` | `get_target_roles` |  |
| GET | `/admin/api/targets/:id/upstream-certificate` | `get_target_upstream_certificate` |  |
| GET | `/admin/api/targets/:id` | `get_target` |  |
| GET | `/admin/api/targets/status` | `get_target_statuses` | The last check of every target that has been checked. |
| GET | `/admin/api/targets` | `get_targets` |  |
| GET | `/admin/api/tickets` | `get_tickets` |  |
| GET | `/admin/api/tls/acme` | `get_acme_settings` | The ACME account and DNS provider used for every listener. |
| GET | `/admin/api/tls/certificates` | `get_tls_certificates` | The certificate of each TLS listener (public parts only). The admin |
| GET | `/admin/api/users/:id/roles` | `get_user_roles` |  |
| GET | `/admin/api/users/:id` | `get_user` |  |
| GET | `/admin/api/users/:user_id/api-tokens` | `get_user_api_tokens` |  |
| GET | `/admin/api/users/:user_id/credentials/certificates` | `get_certificate_credentials` |  |
| GET | `/admin/api/users/:user_id/credentials/otp` | `get_otp_credentials` |  |
| GET | `/admin/api/users/:user_id/credentials/passwords` | `get_password_credentials` |  |
| GET | `/admin/api/users/:user_id/credentials/public-keys` | `get_public_key_credentials` |  |
| GET | `/admin/api/users/:user_id/credentials/sso` | `get_sso_credentials` |  |
| GET | `/admin/api/users` | `get_users` |  |
| PATCH | `/admin/api/users/:user_id/credentials/certificates/:id` | `update_certificate_credential` |  |
| POST | `/admin/api/accounts/:id/reveal` | `reveal_account` |  |
| POST | `/admin/api/accounts` | `create_account` |  |
| POST | `/admin/api/command-acl-rules` | `create_command_acl_rule` |  |
| POST | `/admin/api/command-review/:id/approve` | `approve_command_review` |  |
| POST | `/admin/api/command-review/:id/reject` | `reject_command_review` |  |
| POST | `/admin/api/logs` | `get_logs` |  |
| POST | `/admin/api/management-audit` | `get_management_audit` |  |
| POST | `/admin/api/roles` | `create_role` |  |
| POST | `/admin/api/sessions/:id/close` | `close_session` | Gracefully close a live session: signal its handle so the owning |
| POST | `/admin/api/sessions/:id/terminate` | `terminate_session` | Forcibly terminate a live session. Unlike graceful `close`, which only |
| POST | `/admin/api/ssh/check-host-key` | `check_ssh_host_key` |  |
| POST | `/admin/api/ssh/keys/generate` | `generate_ssh_keys` | Generates Ed25519 and RSA host keys unless host keys exist, and starts |
| POST | `/admin/api/ssh/keys/import` | `import_ssh_key` | Stores a host key, replacing a stored host key with the same algorithm. |
| POST | `/admin/api/ssh/known-hosts` | `add_ssh_known_host` |  |
| POST | `/admin/api/system/restart` | `restart_gateway` |  |
| POST | `/admin/api/system/update/check` | `check_for_update` |  |
| POST | `/admin/api/system/update` | `apply_update` |  |
| POST | `/admin/api/target-groups` | `create_target_group` |  |
| POST | `/admin/api/targets/:id/roles/:role_id` | `add_target_role` |  |
| POST | `/admin/api/targets/check` | `check_targets` | Opens a TCP connection to each target's service port (3 s timeout, 16 at |
| POST | `/admin/api/targets` | `create_target` |  |
| POST | `/admin/api/tickets/:id/rotate` | `rotate_ticket` |  |
| POST | `/admin/api/tickets` | `create_ticket` |  |
| POST | `/admin/api/tls/certificates/:listener/generate` | `generate_tls_certificate` | Replaces the listener's certificate with a new self-signed one and stops |
| POST | `/admin/api/users/:id/roles/:role_id` | `add_user_role` |  |
| POST | `/admin/api/users/:user_id/api-tokens` | `create_user_api_token` |  |
| POST | `/admin/api/users/:user_id/credentials/certificates` | `issue_certificate_credential` |  |
| POST | `/admin/api/users/:user_id/credentials/otp` | `create_otp_credential` |  |
| POST | `/admin/api/users/:user_id/credentials/passwords` | `create_password_credential` |  |
| POST | `/admin/api/users/:user_id/credentials/public-keys` | `create_public_key_credential` |  |
| POST | `/admin/api/users/:user_id/credentials/sso` | `create_sso_credential` |  |
| POST | `/admin/api/users` | `create_user` |  |
| PUT | `/admin/api/accounts/:id` | `update_account` |  |
| PUT | `/admin/api/command-acl-rule/:id` | `update_command_acl_rule` |  |
| PUT | `/admin/api/parameters` | `update_parameters` |  |
| PUT | `/admin/api/role/:id` | `update_role` |  |
| PUT | `/admin/api/target-groups/:id` | `update_target_group` |  |
| PUT | `/admin/api/targets/:id/roles/:role_id/account` | `set_target_role_account` |  |
| PUT | `/admin/api/targets/:id` | `update_target` |  |
| PUT | `/admin/api/tls/acme` | `update_acme_settings` | Saves the ACME account and DNS provider. Changing the directory or contact |
| PUT | `/admin/api/tls/certificates/:listener/acme` | `enable_tls_acme` | Issues the listener's certificate through ACME now and renews it |
| PUT | `/admin/api/tls/certificates/:listener` | `import_tls_certificate` | Stores a certificate and private key for the listener, replacing the |
| PUT | `/admin/api/users/:id/roles/:role_id` | `update_user_role` | Sets or clears the expiry of a role assignment. Clearing it or moving it |
| PUT | `/admin/api/users/:id` | `update_user` |  |
| PUT | `/admin/api/users/:user_id/credentials/public-keys/:id` | `update_public_key_credential` |  |
| PUT | `/admin/api/users/:user_id/credentials/sso/:id` | `update_sso_credential` |  |

<!-- END GENERATED OPERATION INDEX -->
