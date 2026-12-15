# Gated 后端 HTTP API 详细参考

[English](api.md) | 简体中文

本文档列出后端当前对外暴露的全部 HTTP 端点，并标注请求 / 响应结构。

约定：

- 路径中的参数以 `:name` 表示。
- `[OAS]` 表示 OpenAPI 路由（出现在 `/api/openapi.json` 或 `/admin/api/openapi.json`），`[raw]` 表示原始 / 升级类（WebSocket、SSE-like、文件流）。
- 字段类型用 TS 风格写：`string`、`number`、`uuid`（字符串）、`date-time`（RFC 3339 UTC 字符串）、`T[]`、`T | null`、`?: T`（可选）。
- 标注为 **secret — write-only** 的字段只在写入请求里出现；**secret — one-time reveal** 的字段只在创建响应里出现一次，之后任何 read 端点都不会再返回。

源代码来源：

- `crates/gated-admin/src/api/**` — 管理面 OpenAPI
- `crates/gated-admin/src/http_service/api/**` — 用户面 OpenAPI + 原始端点
- `crates/gated-admin/src/http_service/mod.rs`、`crates/gated-admin/src/lib.rs`、`crates/gated/src/commands/run.rs` — 显式 `at(..)` / `nest(..)` 挂载

错误响应以 JSON 字符串（`Json<String>`）、纯文本（内部错误和中间件拒绝，如 `403 "administrator role is required"`），或在 SFTP 等少数结构化错误中以带 `error` / `message` 的对象给出原因。`404` 以及部分 `409` / `429` 没有响应体。Web 端用全局提示显示该原因；没有原因时显示对应状态码的通用说明。

---

## 1. 用户面 API（前缀 `/api`）

### 1.1 鉴权 (`auth.rs`)

#### `POST /api/auth/login` — `login` [OAS]

- Summary：使用用户名 + 密码开始或推进 HTTP 会话的 `AuthState`。
- Path / Query：无。
- Body (`Json<LoginRequest>`)：
  - `username: string`
  - `password: string`（secret — write-only）
- Responses：
  - `201 Created` — 空 body；服务端会话写入或刷新名为 `gated-http-session` 的 cookie，会话里写入 `SessionAuthorization::User(username)`。
  - `401 Unauthorized` — `Json<LoginFailureResponse> { state: ApiAuthState }`。`Failed` = 拒绝；`*Needed` 表示密码通过但还需要其它因子。

#### `POST /api/auth/otp` — `otpLogin` [OAS]

- Summary：作为下一因子向当前会话的 `AuthState` 提交 TOTP。
- Body：`{ otp: string }`（secret — write-only）。
- Responses：
  - `201 Created` — 空 body；会话升级同 `login`。
  - `401 Unauthorized` — `Json<LoginFailureResponse>`；`NotStarted` 表示会话没有挂载 `auth_state_id`。

#### `PUT /api/auth/session-lifetime` — `set_session_lifetime` [OAS]

- Summary：设置调用者浏览器会话无操作时保持登录的时长。登录前（登录页设置）和登录后都可调用。
- Body：`{ seconds: u64 }`，取值须为 `/api/info` 中 `session_lifetime_options` 之一。
- Responses：`204 No Content`；值不在可选项内时 `400` `Json<String>`。
- 超过该时长没有活动会话即结束。会话的每个请求都算活动，但对 Web 界面自动轮询或自动重新获取的接口发出的 `GET` 请求除外（`http_service/session.rs` 中的 `BACKGROUND_PATHS`：`/admin/api/sessions`、`/admin/api/management-sessions`、`/admin/api/command-reviews`、`/admin/api/system/update`、`/api/admin/encryption/lock-status`、`/api/auth/session`、`/api/auth/state`、`/api/auth/web-auth-requests`、`/api/profile/sessions` 及其子路径）。

#### `GET /api/auth/session` — `check_session` [OAS]

- Summary：调用者的浏览器会话是否仍处于登录状态，以及在没有新活动的情况下还能保持多久。不计为活动；SPA 每分钟以及标签页重新可见时查询一次，会话失效后回到登录页。用户菜单把 `expires_in` 显示为倒计时。
- Responses：`200` `{ expires_in }`（秒）/ `401`。

#### `POST /api/auth/activity` — `report_activity` [OAS]

- Summary：把调用者的浏览器会话标记为此刻在用，从现在起保持登录所选时长。SPA 在跳转页面时调用（最多每分钟一次），因为页面数据有缓存时跳转可能不发其他请求。受 `require_auth` 保护。
- Responses：`204 No Content`。

#### `POST /api/auth/logout` — `logout` [OAS]

- Summary：清空当前会话并解除其在 `SessionStore` 的服务端 handle。
- Body：无。
- Responses：`201 Created`，空 body。

#### `GET /api/auth/state` — `get_default_auth_state` [OAS]

- Summary：返回会话 `auth_state_id` 指向的进行中 `AuthState`。
- Responses：
  - `200 OK` — `Json<AuthStateDescription>`。
  - `404 Not Found` — 会话没有 `auth_state_id` 或在 store 中已不存在。

#### `DELETE /api/auth/state` — `cancel_default_auth` [OAS]

- Summary：强制拒绝会话上的进行中 `AuthState`，从 store 中移除并清掉会话里的 id。
- Responses：
  - `200 OK` — `Json<AuthStateDescription>`（`state: Failed`）。
  - `404 Not Found` — 会话没有挂载 state。

#### `GET /api/auth/web-auth-requests` — `get_web_auth_requests` [OAS]

- Summary：列出当前用户所有等待浏览器审批的 `AuthState`。Wrapped in `require_auth`，必须是 `Session::User`。
- Responses：
  - `200 OK` — `Json<AuthStateDescription[]>`。
  - `404 Not Found` — 授权不是 `Session::User`（例如 `UserToken`/`AdminToken`/`Ticket`）。
  - `401 Unauthorized` — `require_auth` 拒绝（无任何凭证）。

#### `GET /api/auth/state/:id` — `get_auth_state` [OAS]

- Summary：按 id 获取 `AuthState`，必须属于当前用户（按 username 校验）。
- Path：`id: uuid`。
- Responses：`200 OK` `Json<AuthStateDescription>` / `404` / `401`（同上）。

#### `POST /api/auth/state/:id/approve` — `approve_auth` [OAS]

- Summary：向指定 `AuthState` 添加 `WebUserApproval`；如已满足策略则 `complete`。
- Path：`id: uuid`。
- Responses：`200 OK` `Json<AuthStateDescription>`（可能为 `Success`）/ `404` / `401`。

#### `POST /api/auth/state/:id/reject` — `reject_auth` [OAS]

- Summary：拒绝指定 `AuthState`。
- Path：`id: uuid`。
- Responses：`200 OK` `Json<AuthStateDescription>`（`state: Failed`）/ `404` / `401`。

#### `POST /api/auth/state/continue` — `continue_default_auth` [OAS]

- Summary：剩余因子已在其它设备上通过网页审批授予时，由发起登录的浏览器调用以完成登录。审批端点运行在审批者的会话里，无法授权发起者的 HTTP 会话。
- Responses：`200 OK` `Json<AuthStateDescription>`；状态为 `Success` 时同时授权当前会话、清掉 `auth_state_id` 并写 `auth_web_approval_succeeded` 审计。`404` 会话没有 `auth_state_id` 或已不在 store 中。

#### `GET /api/auth/web-auth-requests/stream` — `api_get_web_auth_requests_stream` [raw]

- 升级为 **WebSocket**（不是 SSE）。需要 `Session::User`，否则 `require_auth` 返回 `401`。
- 升级后服务端每收到一条 `auth_state_store.subscribe_web_auth_request()` 广播且其 username 匹配当前用户时，发送一个 `Message::Text(payload)`，payload 是 `AuthState` 的纯 UUID 字符串。客户端收到后通过 `GET /api/auth/state/:id` 取详情。无心跳，发送或接收错误即关闭连接。

### 1.2 SSO (`sso_provider_list.rs`, `sso_provider_detail.rs`)

#### `GET /api/sso/providers` — `get_sso_providers` [OAS]

- Summary：列出已配置的 SSO 提供者（按 `label` 升序）。
- Responses：`200 OK` `Json<SsoProviderDescription[]>`。

#### `GET /api/sso/providers/:name/start` — `start_sso` [OAS]

- Summary：开始 SSO 流程；构造回调 URL（必须通过 provider 的 `return_domain_whitelist`），创建 `SsoLoginRequest`，并把 `SsoContext` 存入会话。
- Path：`name: string`。
- Query：`next?: string` — SSO 成功后回跳的相对路径（写入 `SsoContext.next_url`）。
- Responses：
  - `200 OK` — `Json<StartSsoResponseParams> { url: string }`。
  - `404 Not Found` — 未匹配到 provider。

#### `GET /api/sso/return` — `return_to_sso` [OAS]

- Summary：OAuth/OIDC 回调（provider 把浏览器带 `?code=` 带回这里）；验证 code、换 id-token、映射邮箱→用户名、完成 `AuthState`、应用 SSO 组→角色映射，然后 302/307 跳转到 `next_url`。
- Query：`code?: string`。
- Responses：
  - `307 Temporary Redirect` — `Location` 指向 `<next_url>`（成功）或 `/ui/?login_error=<msg>`（失败）。如果 `next_url` 以 `/` 开头且 `SsoContext.return_host` 已记录，会重写为 `https://<return_host><next_url>`。成功后会话升级为 user 会话并存储 `SsoLoginState`。

#### `POST /api/sso/return` — `return_to_sso_with_form_data` [OAS]

- Summary：`response_mode=form_post` 的 SSO 提供者使用的等价端点（Apple 等）。
- Body：`Form<ReturnToSsoFormData>`（`application/x-www-form-urlencoded`）`{ code?: string }`。
- Responses：`200 OK` `Html<string>` — 一段自动 `location.href = <url>` 的 HTML。

#### `GET /api/sso/logout` — `initiate_sso_logout` [OAS]

- Summary：使用会话里 `SsoLoginState` 的 id_token 在 IdP 发起 SLO；无论结果如何都先清掉本地会话。
- Responses：
  - `200 OK` — `Json<StartSloResponseParams> { url: string }`。
  - `400 Bad Request` — 会话没有 `SsoLoginState`。
  - `404 Not Found` — 已配置的 provider 已被删除。

### 1.3 实例信息与目标 (`info.rs`, `targets_list.rs`)

#### `GET /api/info` — `get_info` [OAS]

- Summary：用于 SPA 启动的实例 / 会话信息。
- Responses：`200 OK` `Json<Info>`。`site_title`（未设置为 `null`）对未鉴权请求同样返回，供登录页显示。未鉴权时 `version`、`ports.*` 均为 `null`；`setup_state` 仅对 admin 且 users 或 targets 计数 ≤ 1 时返回。`session_lifetime` 为当前会话的空闲时长（秒，默认 `admin.session_max_age`）；`session_lifetime_options` 为可选项：30 分钟、1 小时、4 小时、8 小时、24 小时中不超过 `admin.cookie_max_age` 的值，外加默认值。
- `max_api_token_duration_seconds`（`null` 表示不限制或未登录）是用户可创建的 API 令牌的最长有效期。
- `mfa_setup_required`：强制 MFA 开启且当前登录用户没有 OTP 设备时为 `true`。此时该用户的其他调用一律返回 `403`，并带响应头 `X-Gated-Mfa-Setup-Required: 1`；登录、登出、`/api/info` 和两个 OTP 绑定调用除外（见 `docs/architecture/auth.zh-CN.md`“强制 MFA”）。
- 配置了 `admin.user_api_token_allowed_endpoints` 时，用用户 API 令牌认证的请求访问不在列表中的端点（包括本端点）一律返回 `403`（条目格式 `"<METHOD> <path>"`，路径以 `*` 结尾表示前缀匹配）。会话与管理令牌不受限制。

#### `GET /api/targets` — `get_targets` [OAS]

- Summary：列出当前主体可访问的目标。Wrapped in `require_auth`。
- Query：`search?: string` — 不区分大小写子串，匹配 target.name 或 group.name。
- Responses：`200 OK` `Json<TargetSnapshot[]>`。Ticket 会话只会看到 ticket 绑定的那一个目标。`status` 为该目标最近一次存活检测（`TargetStatusInfo`，见 §2.5），从未检测为 `null`；普通用户只读，只有管理员能发起检测。

#### `GET /api/targets/:name/accounts` — `get_target_accounts` [OAS]

- Summary：当前用户连接该目标时需要从中选择的账号。
- Responses：`200 OK` `Json<string[]>` — 仅当用户的角色把该目标映射到多个账号时返回排序后的账号名，否则 `[]`（无需选择）。目标不存在或未授权 `404`。

> **按角色分配账号。** 每条目标↔角色绑定可以指定目标已绑定账号中的一个（`target_roles.account_id`，用 `PUT /admin/api/targets/:id/roles/:role_id/account` 设置）。用户以授予访问权的角色所指定的账号登录；未指定账号的绑定使用目标默认登录（主账号或内联凭据）。当用户的角色对应多个账号时由用户选择：
> - 原生 SSH / MySQL / PostgreSQL 客户端：登录名写成 `<user>:<target>:<account>`（或 `<user>#<target>#<account>`）；不写则连接被拒绝并列出可选账号；
> - Web 终端、文件管理与 SQL 控制台：查询参数 `account`（界面会在连接前询问）。
>
> 指定用户角色未映射的账号会被拒绝。每次选择写一条 `Target account selected` 审计（`account`），被拒写 `Target account not selected`。限制：HTTP 目标始终使用默认登录；内联凭据登录无法按名指定，只有在它是用户唯一选择时才可用。

> 所有 `/api/profile/*` 端点（§1.4–§1.7）对票据会话返回 `403`：票据只能访问其绑定的目标，不能操作背后的账户。

### 1.4 个人凭据 (`credentials.rs`)

> 全部路径外层包了 `parameters_based_auth`：如果 `parameters.allow_own_credential_management = false`，**所有**这些端点直接返回 `403 Forbidden` plain text `"Credential management is disabled"`，而不是 OpenAPI 枚举的 `403` 变体。

#### `GET /api/profile/credentials` — `get_my_credentials` [OAS]

- Responses：`200 OK` `Json<CredentialsState>` / `401 Unauthorized`（无法解析当前主体到 `User`）/ `403`（参数开关）。

#### `POST /api/profile/credentials/password` — `change_my_password` [OAS]

- Body：`{ old_password: string, password: string }`（secret — write-only）。
- Responses：`201 Created` `Json<PasswordState>`（字面量 `"Set"`）/ `400` `Json<string>`（新密码不符合密码策略，消息说明缺少什么）/ `401` / `403`。

#### `POST /api/profile/credentials/public-keys` — `add_my_public_key` [OAS]

- Body：`Json<NewPublicKeyCredential> { label: string, openssh_public_key: string, password?: string, otp?: string }`。
- 浏览器会话需确认身份：已绑定 OTP 时用 `otp`，否则用 `password`；两者都没有的用户（仅 SSO）无需确认。API 令牌无需确认。每次请求都要确认，没有宽限窗口。
- Responses：`201 Created` `Json<ExistingPublicKeyCredential>` / `400`（不是 OpenSSH 公钥，或 `confirmation required: otp|password`）/ `401`（确认被拒绝；OTP 码只能用一次）/ `403` / `429`。返回完整的 `openssh_public_key` 及其 SHA256 `fingerprint`。

#### `DELETE /api/profile/credentials/public-keys/:id` — `delete_my_public_key` [OAS]

- Path：`id: uuid`。
- Responses：`204` / `401` / `404` / `403`。

#### `POST /api/profile/credentials/otp/begin` — `begin_my_otp` [OAS]

- 开始 OTP 绑定：服务端生成密钥并暂存待确认（10 分钟有效），只返回 provisioning URI，原始密钥不会返回。
- Responses：`201 Created` `{ provisioning_uri: string }`（`otpauth://`）/ `401` / `403`（含 ticket 会话）。

#### `POST /api/profile/credentials/otp` — `add_my_otp` [OAS]

- 确认 OTP 绑定：Body `{ otp: string }`，必须是 `begin` 生成的密钥对应的当前验证码。成功后才保存凭据，并在 `http`/`ssh` 链上 push `Totp`。
- Responses：`201 Created` `Json<ExistingOtpCredential> { id: uuid }` / `401` / `403` `Json<string>`：没有进行中的绑定或已过期（10 分钟，或网关重启）、验证码错误、验证码已被使用，或 ticket 会话。

#### `DELETE /api/profile/credentials/otp/:id` — `delete_my_otp` [OAS]

- 如果删除后用户已无 OTP，自动从凭据策略移除 `Totp` 要求。
- Responses：`204` / `401` / `404` / `403`（参数开关；或强制 MFA 期间删除用户最后一个设备时返回 `Json<string>`）。

#### `POST /api/profile/credentials/certificates` — `issue_my_certificate` [OAS]

- Body：`Json<IssueCertificateCredentialRequest> { label: string, public_key_pem: string }`。
- Responses：`201 Created` `Json<IssuedCertificateCredential>`，含 `credential` + `certificate_pem`（secret — one-time reveal）/ `401` / `403`。

#### `DELETE /api/profile/credentials/certificates/:id` — `revoke_my_certificate` [OAS]

- 写入 `CertificateRevocation` 行后删除凭据。
- Responses：`200 OK` 空 body（实现使用 `Ok` 变体而非 `Ok(Json)`）/ `401` / `404` / `403`。

### 1.5 个人 API Token (`api_tokens.rs`)

#### `GET /api/profile/api-tokens` — `get_my_api_tokens` [OAS]

- Responses：`200 OK` `Json<ExistingApiToken[]>` / `401`。

#### `POST /api/profile/api-tokens` — `create_api_token` [OAS]

- Body：`Json<NewApiToken> { label: string, expiry: date-time }`。
- Responses：`201 Created` `Json<TokenAndSecret> { token, secret }`（`secret` — one-time reveal）/ `400`（`expiry` 不在未来）/ `401` / `400`（`expiry` 超出 `max_api_token_duration_seconds` 允许的范围）/ `403`（请求本身用 API 令牌认证时；令牌不能签发新令牌）。

#### `DELETE /api/profile/api-tokens/:id` — `delete_my_api_token` [OAS]

- Responses：`204` / `401` / `404`。

### 1.6 个人票据 (`tickets.rs`)

#### `GET /api/profile/tickets` — `get_my_tickets` [OAS]

- Responses：`200 OK` `Json<ExistingProfileTicket[]>` / `401`。

#### `POST /api/profile/tickets` — `create_my_ticket` [OAS]

- Body：`Json<NewProfileTicket>`：
  - `target_name: string`（trim 后不能为空）
  - `expiry?: date-time | null`（如有必须 > 现在）
  - `number_of_uses?: int16 | null`（如有必须 > 0）
  - `description?: string | null`
- Responses：
  - `201 Created` — `Json<ProfileTicketAndSecret> { ticket, secret }`（`secret` — one-time reveal）。
  - `400 Bad Request` — `Json<string>`：`"target_name is required"` / `"expiry must be in the future"` / `"number_of_uses must be positive"`。
  - `401` / `403 Forbidden` — `Json<string> "not authorized for this target"`。

#### `POST /api/profile/tickets/:id/rotate` — `rotate_my_ticket` [OAS]

- Summary：替换调用者某个临时授权的密钥。旧密钥立即失效，用旧密钥打开的会话被结束；剩余次数和过期时间不变。
- Responses：`200 OK` `ProfileTicketAndSecret`（新密钥只返回这一次）/ `401` / `404`。

#### `DELETE /api/profile/tickets/:id` — `delete_my_ticket` [OAS]

- Responses：`204` / `401` / `404`。

### 1.6.1 个人会话 (`sessions.rs`)

#### `GET /api/profile/sessions` — `get_my_sessions` [OAS]

- 当前用户自己的会话，按开始时间倒序，最多 500 条；不含管理面 HTTP 会话。
- Responses：`200 OK` `Json<SessionSnapshot[]>` / `401`。

### 1.7 SQL 控制台 (`db_query.rs`)

> 所有 4 个端点的错误统一走 `DbError` 信封：`Json<ErrorBody> { error: string }`；`429` 还会带 `Retry-After: <seconds>`。状态码：`400 / 401 / 403 / 404 / 429 / 500 / 502`。
> 4 个端点都接受查询参数 `account?: string` 选择登录账号（见 §1.3）；未选择或不可用时 `400`。

#### `GET /api/db/schemas/:target_name` — `get_db_schemas` [OAS]

- Path：`target_name: string`（`^[A-Za-z0-9._-]+$`，≤ 128 字符）。
- Responses：`200 OK` `Json<SchemaList> { schemas: string[], default_schema?: string, readonly: bool, kind: "MySql" | "Postgres" }`。系统库（`mysql`/`performance_schema`/`information_schema`/`sys`、`information_schema`/`pg_*`）已剔除。

#### `GET /api/db/tables/:target_name` — `get_db_tables` [OAS]

- Query：`schema: string`（必填，缺失 / 空 → `400 "schema query param required"`）。
- Responses：`200 OK` `Json<TableList> { tables: { name: string, type: string }[] }`。

#### `GET /api/db/columns/:target_name` — `get_db_columns` [OAS]

- Query：`schema: string`、`table: string`。
- Responses：`200 OK` `Json<ColumnList> { columns: { name, data_type, nullable, primary_key }[] }`。

#### `POST /api/db/query/:target_name` — `run_db_query` [OAS]

- Body：
  - `sql: string`（trim 后不能为空）
  - `limit?: int64 | null`（默认 1000，clamp 到 [1, 10000]）
  - `console_session_key?: string | null`（不同请求带相同 key 时被归入同一个 audit recording，session_id 取 SHA-256(key) 前 16 字节构成 UUIDv5 风格 id）
- Responses：`200 OK` `Json<QueryResponse>`（见 schemas 节）。
- 行为：执行前由 `validate_readonly_sql` 强制 readonly 约束（违反返回 `403`），服务端 30 s 超时，行 ≥ limit 或 JSON ≥ 5 MiB 时截断（`truncated: true`）。

### 1.8 终端 WebSocket（非 OpenAPI）

> 所有终端都接受查询参数 `account?: string` 选择登录账号（见 §1.3）。未选择或不可用时通过 `MSG_STATUS {status:"error"}` 帧报告。

#### `GET /api/ssh/terminal/:target_name` — `api_ssh_terminal` [raw]

- 升级前校验：`target_name` 必须满足正则，否则 `400 "Invalid target name"`；未鉴权 `401 "Not authenticated"`；并发会话超 `MAX_SESSIONS_PER_USER = 10` 时 `429 "Too many concurrent terminal sessions"`。
- 升级后帧 = 二进制；首字节为消息类型，余下是 payload：
  - `0x00 MSG_TERMINAL_DATA` — 双向：原始终端字节。
  - `0x01 MSG_RESIZE` — 客户端 → 服务端：JSON `{ cols: u32, rows: u32 }`。
  - `0x02 MSG_STATUS` — 服务端 → 客户端：JSON `{ status, message }`，`status` ∈ `"info" | "connected" | "closed" | "error" | "rate_limited"`。
    `connected` 帧额外带 `details`：`{ session_id, address, username, host_key?: { algorithm, fingerprint } }`。
  - `0x03 MSG_HOST_KEY_VERIFY` — 仅当 `ssh.host_key_verification = prompt` 且远端 host key 未知：
    - 服务端 → 客户端：`{ status: "host_key_verify", algorithm, key_base64, fingerprint, host, port }`；`fingerprint` 为 OpenSSH 格式的 `SHA256:…`，`host`/`port` 为目标地址。
    - 客户端 → 服务端：`{ accepted: bool }`，必须 60 s 内到达。
- Keepalive：服务端每 30 s `Ping`。无自定义 close code，错误用最后一帧 `MSG_STATUS` 反馈。
- 主机密钥错误：已知主机密钥不一致时，`MSG_STATUS {status:"error"}` 的 message 以 `Host key mismatch` 开头并给出收到与已知的两个 `SHA256:` 指纹；`auto_reject` 拒绝未知密钥时提示由管理员在 Known hosts 中添加。

数据库目标没有终端端点；Web UI 用 SQL 控制台（`/api/db/*`）打开它们。

### 1.9 文件管理 (`sftp.rs`)

> 通过网关自身的 SSH 客户端对 SSH 目标开 SFTP 子系统。除目标授权外还要求用户在该目标上至少有一个 `allow_file_transfer = true` 的角色，否则 `403 "File transfer is not allowed on this target"`。错误统一为 `Json<SftpErrorBody> { error: string }`；状态码 `400 / 401 / 403 / 404 / 409 / 413 / 429 / 500 / 502`。SFTP `NoSuchFile` → `404`、`PermissionDenied` → `403`、其余 SFTP 状态 → `400`，传输错误 → `502`。

- 账号：所有端点接受查询参数 `account?: string`（见 §1.3）；未选择或不可用时 `400`。
- 连接：每个（用户, 目标, 账号）复用一个 SFTP 连接，空闲 5 分钟关闭；每用户最多 4 个连接，超过 `429`。每个连接登记为一个 `WebSFTP` 会话，可在会话监控里关闭。
- 主机密钥：未知密钥只在 `auto_accept` 下接受，否则 `409` 并给出 `SHA256:` 指纹，提示先用 Web 终端确认；已知密钥不一致同样 `409`。
- 审计：所有变更与传输（不含列目录）写入该会话名为 `web-files` 的 `FileAudit` 录像（`origin: "web"`），并记一条 `target: audit` 日志；查询见 §2.14。

#### `GET /api/sftp/:target_name/list` — `sftp_list` [OAS]

- Query：`path?: string`（缺省为登录目录）。
- Responses：`200 OK` `Json<SftpListing> { path: string, entries: SftpEntry[] }`；`path` 为规范化后的绝对路径，`entries` 目录在前、按名称排序，不含 `.`/`..`。

#### `POST /api/sftp/:target_name/mkdir` — `sftp_mkdir` [OAS]
#### `POST /api/sftp/:target_name/rename` — `sftp_rename` [OAS]
#### `POST /api/sftp/:target_name/remove` — `sftp_remove` [OAS]

- Body：`{ path }` / `{ from, to }` / `{ path, directory?: bool }`（`directory: true` 删除空目录）。
- Responses：`204`。

#### `GET /api/sftp/:target_name/download` — `api_sftp_download` [raw]

- Query：`path: string`。流式返回 `application/octet-stream`，带 `Content-Disposition: attachment`（RFC 5987 文件名）与 `Content-Length`（若可得）。传输结束后审计实际字节数。

#### `PUT /api/sftp/:target_name/upload` — `api_sftp_upload` [raw]

- Query：`path: string`、`overwrite?: bool`。请求体即文件内容，流式写入。
- Responses：`204`；文件已存在且未带 `overwrite=true` → `409`；超过 1 GiB → `413`。

### 1.10 OpenAPI 元数据

- `GET /api/openapi.json` — 规范。
- `GET /api/playground` — Stoplight Elements UI。

---

## 2. 管理面 API（前缀 `/admin/api`）

### 2.1 会话 (`sessions_list.rs`, `sessions_detail.rs`)

#### `GET /admin/api/sessions` — `get_sessions` [OAS]

- Query：`offset?: u64`（默认 0）、`limit?: u64`（默认 100）、`active_only?: bool`（默认 false）、`closed_only?: bool`（默认 false，仅已结束）、`logged_in_only?: bool`（默认 false）、`protocol?: ssh|mysql|postgres|http|rdp|vnc`（协议族，含对应的 Web 终端/SFTP；未知值返回空）、`search?: string`（匹配用户名或目标快照，完整 UUID 时也匹配会话 ID）、`since?: RFC3339`（开始时间不早于）、`target_id?: uuid`、`username?: string`（精确匹配）。
- 会话记录在认证成功时才写入；认证失败的连接不产生会话，改为写一条 `auth_login_rejected` 审计日志（`protocol`、`username`、`target`、`client_ip`，SSH 另有 `methods`），每个失败连接一条。
- Responses：`200 OK` `Json<PaginatedResponse<SessionSnapshot>>`。

#### `DELETE /admin/api/sessions` — `close_all_sessions` [OAS]

- 关闭内存中所有活跃会话并清掉调用者自身的 cookie 会话。
- Responses：`201 Created`，空 body。

#### `GET /admin/api/sessions/:id` — `get_session` [OAS]

- Responses：`200 OK` `Json<SessionSnapshot>` / `404`。

#### `GET /admin/api/sessions/:id/recordings` — `get_session_recordings` [OAS]

- Responses：`200 OK` `Json<Recording[]>`（按 started 倒序）。

#### `POST /admin/api/sessions/:id/close` — `close_session` [OAS]

- Responses：`201 Created` 空 body / `404`（会话当前不在 state 中）。

#### `POST /admin/api/sessions/:id/terminate` — `terminate_session` [OAS]

- 强制终止：通知会话 handle 的同时立即从实时注册表移除并在数据库标记结束，协议循环卡住时也不会残留。`close` 只发信号、等协议循环自行退出。
- Responses：`201 Created` 空 body / `404`。

#### `DELETE /admin/api/sessions/:id` — `delete_session` [OAS]

- 删除会话记录及其录像文件与记录、日志行；仍在线的会话先关闭。删除前写管理审计。
- Responses：`200` 空 body / `404`。

#### `DELETE /admin/api/sessions/closed` — `delete_closed_sessions` [OAS]

- 删除所有已结束会话及其录像和日志行，在线会话不受影响。删除前写管理审计。
- Responses：`200 OK` `Json<number>`（删除的会话数）。

#### `GET /admin/api/sessions/changes` — `api_get_sessions_changes_stream` [raw]

- 升级为 WebSocket（**不是** SSE）。每次全局会话广播触发时发送一个空 `Text("")` 帧（"有变化，请重新拉取"）。

### 2.2 录像 (`recordings_detail.rs` + `lib.rs` raw)

#### `GET /admin/api/recordings/:id` — `get_recording` [OAS]

- Responses：`200 OK` `Json<Recording>` / `404`。

#### `GET /admin/api/recordings/:id/http-proxy` — `get_http_proxy_recording` [OAS]

- 注意：实现未声明鉴权（无 `AnySecurityScheme` 参数）。
- Responses：`200 OK` `Json<HttpProxyRecordingItem[]>`；当录像不存在或不是 `http_proxy` 时返回 `404`。

#### `GET /admin/api/recordings/:id/cast` — `api_get_recording_cast` [raw]

- 返回 asciinema asciicast v2 流；`Content-Type: text/plain; charset=utf-8`，每行一个 JSON 值，以 `\n` 分隔。首行 `{"version":2,"width":W,"height":H,"title":<name>,"time":0.0}`；后续行要么是新的 header（PTY resize），要么是 `[time, "i"|"o"|"e", data]`。
- `404` 当录像缺失或不是 `terminal`；`500` 文件 / JSON 错误。

#### `GET /admin/api/recordings/:id/stream` — `api_get_recording_stream` [raw]

- 升级 WebSocket。首条文本帧 `{ start: true, live: bool }`。`live` 时后续 `{ data: AsciiCast }`，最后 `{ end: true }`；`!live` 时只发 start。

#### `GET /admin/api/recordings/:id/tcpdump` — `api_get_recording_tcpdump` [raw]

- `Content-Type: application/octet-stream`，原始 pcap 字节。
- `404` 当录像缺失或不是 `traffic`；`500` 文件 IO 错误。

### 2.3 用户 (`users.rs`)

#### `GET /admin/api/users` — `get_users` [OAS]

- Query：`search?: string` — `LIKE %search%`。
- Responses：`200 OK` `User[]`。

#### `POST /admin/api/users` — `create_user` [OAS]

- Body：`CreateUserRequest { username: string, description?: string }`。
- Responses：`201 Created` `User` / `400` `"name"`（用户名为空）。

#### `GET /admin/api/users/:id` — `get_user` [OAS]

- Responses：`200 OK` `User` / `404`。

#### `PUT /admin/api/users/:id` — `update_user` [OAS]

- Body：`UserDataRequest { username, credential_policy?, description?, rate_limit_bytes_per_second?, allowed_ip_ranges?: string[] }`。
- `allowed_ip_ranges`：该用户可以登录、使用 API 令牌和工单的 IP 地址与 CIDR 网段（IPv4 或 IPv6），对所有监听端口生效。`null`、缺省或空列表表示不限制（更新会整体替换已存的列表）。格式错误的条目返回 `400` 并指出该条目。用户相关端点返回的 `User` 对象包含该列表（`null` 表示不限制）。
- Responses：`200 OK` `User` / `404`。

#### `DELETE /admin/api/users/:id` — `delete_user` [OAS]

- 同时删除角色绑定。
- Responses：`204` / `404`。

#### `GET /admin/api/users/:id/roles` — `get_user_roles` [OAS]
- `200 OK` `UserRole[]` / `404`。`UserRole` 是 `Role` 加上 `expires_at?: datetime`（`null` 表示永不过期）。已过期的分配在被删除或延期之前仍会列出；`GET /admin/api/users` 的 `roles` 名称列表不包含它。

#### `POST /admin/api/users/:id/roles/:role_id` — `add_user_role` [OAS]
- `201 Created` 空 body / `409` 已存在（已有分配已过期时同样返回 `409`，请用 `PUT` 延期）。新建的分配永不过期。

#### `PUT /admin/api/users/:id/roles/:role_id` — `update_user_role` [OAS]
- Body `UserRoleUpdate { expires_at: datetime | null }`：分配的结束时间；`null` 表示永久。设置为将来的时间或 `null` 可恢复已过期的分配。
- 到达 `expires_at` 之后，该角色不再授予用户任何权限（目标访问、文件传输、按角色生效的命令规则、`admin` 角色），由它准入的会话会在约 15 秒内被关闭。
- Responses：`200 OK` `UserRole` / `400` `Json<string>`（`expires_at` 不在将来）/ `404`（用户没有该角色）。

#### `DELETE /admin/api/users/:id/roles/:role_id` — `delete_user_role` [OAS]
- `204` / `404`。

### 2.4 用户凭据子资源

#### 密码 (`password_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/passwords` — `200 OK` `ExistingPasswordCredential[]`（只有 `{ id }`）。
- `POST /admin/api/users/:user_id/credentials/passwords` — Body `{ password: string }`（secret — write-only），`201 Created` `ExistingPasswordCredential`；密码不符合密码策略时返回 `400` `Json<string>`。
- `DELETE /admin/api/users/:user_id/credentials/passwords/:id` — `204` / `404`。

#### 公钥 (`public_key_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/public-keys` — `200 OK` `ExistingPublicKeyCredential[]`。
- `POST /admin/api/users/:user_id/credentials/public-keys` — Body `{ label, openssh_public_key }`，`201` `ExistingPublicKeyCredential`。
- `PUT /admin/api/users/:user_id/credentials/public-keys/:id` — 同 Body，`200` / `404`。
- `DELETE /admin/api/users/:user_id/credentials/public-keys/:id` — `204` / `404`。

#### OTP (`otp_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/otp` — `200 OK` `ExistingOtpCredential[]`（`{ id }`）。
- `POST /admin/api/users/:user_id/credentials/otp` — Body `{ secret_key: byte[] }`（secret — write-only），`201` `ExistingOtpCredential`。
- `DELETE /admin/api/users/:user_id/credentials/otp/:id` — 当用户最后一个 OTP 被删时同步从 policy 移除 OTP 要求，`204` / `404`。

#### SSO (`sso_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/sso` — `200 OK` `ExistingSsoCredential[]`。
- `POST /admin/api/users/:user_id/credentials/sso` — Body `{ provider?: string | null, email: string }`，`201` `ExistingSsoCredential`。
- `PUT /admin/api/users/:user_id/credentials/sso/:id` — 同 Body，`200` / `404`。
- `DELETE /admin/api/users/:user_id/credentials/sso/:id` — `204` / `404`。

#### 证书 (`certificate_credentials.rs`)

- `GET /admin/api/users/:user_id/credentials/certificates` — `200 OK` `ExistingCertificateCredential[]`。
- `POST /admin/api/users/:user_id/credentials/certificates` — Body `{ label, public_key_pem }`，`201` `IssuedCertificateCredential`（含 `certificate_pem`，secret — one-time reveal）。
- `PATCH /admin/api/users/:user_id/credentials/certificates/:id` — Body `{ label }`，`200` / `404`。
- `DELETE /admin/api/users/:user_id/credentials/certificates/:id` — 写入 `CertificateRevocation` 行后删除凭据，`204` / `404`。

#### API Token (`api_tokens.rs`)

- `GET /admin/api/users/:user_id/api-tokens` — `200 OK` `ExistingApiToken[]`。
- `POST /admin/api/users/:user_id/api-tokens` — Body `{ label, expiry: date-time }`：
  - `201 Created` `TokenAndSecret`（`secret` — one-time reveal）。
  - `400` `"expiry must be in the future"` / `"label is required"`。
- `DELETE /admin/api/users/:user_id/api-tokens/:id` — `204` / `404`。

### 2.5 目标 (`targets.rs`)

#### `GET /admin/api/targets` — `get_targets` [OAS]

- Query：`search?: string`、`group_id?: uuid`。
- Responses：`200 OK` `Target[]`。绑定了账号的目标 inline 凭据整体清空；未绑定账号的目标保留用户名与认证方式，仅清空密钥字段。`accounts` 已填充，`allow_roles` 为绑定的 role ids（字符串）。

#### `POST /admin/api/targets` — `create_target` [OAS]

- Body：`TargetDataRequest`：
  - `name: string`（去除首尾空白后非空；首尾空白会被移除，`options` 中的主机或 URL 同样处理）
  - `description?: string`
  - `options: TargetOptions`
  - `accounts?: TargetAccountBinding[]`（`{ account_id: i32, role: "primary"|"fallback"|"readonly" }`；非空列表进入 account-mode 并清空 inline 凭据；空列表 `[]` 表示使用 inline 凭据并移除已有绑定；省略则不改动绑定）
  - `rate_limit_bytes_per_second?: u32`
  - `group_id?: uuid`
- Responses：
  - `201 Created` `Target`。
  - `400` `"name"`（空名）。
  - `409` `"Name already exists"`。
  - `422` `"accounts cannot be mixed with inline credentials"` / `"SSH public-key auth needs a private key or a bound account"`（网关不再有全局密钥）/ `"accounts must include a primary binding"` / `"account {id} not found"` / `"account {id} kind {kind} is not compatible with target kind"`。

#### `GET /admin/api/targets/:id` — `get_target` [OAS] — `200` / `404`。

#### `PUT /admin/api/targets/:id` — `update_target` [OAS]

- Body 同 create。`options` 的 `kind` 必须与已存储记录一致。
- inline 模式下，密钥字段留空（且认证方式未变）会保留已存储的密钥，因此 GET → PUT 往返不会抹掉密钥。
- 更新后会重应用 rate limit 并使该目标的 DB pool 失效。
- Responses：`200` / `400`（kind 不一致，空 body）/ `404` / `422`（同 create）。

#### `DELETE /admin/api/targets/:id` — `delete_target` [OAS]

- 同步删除角色绑定和已保存的存活状态；SSH 目标会删除其 host:port 对应的 known-hosts；使该目标的 DB pool 失效。
- Responses：`204` / `404`。

#### `GET /admin/api/targets/:id/known-ssh-host-keys` — `get_ssh_target_known_ssh_host_keys` [OAS]

- Responses：`200 OK` `SSHKnownHost[]` / `400`（目标不是 SSH）/ `404`。

#### `GET /admin/api/targets/:id/upstream-certificate` — `get_target_upstream_certificate` [OAS]

- 对 HTTP 目标的上游做一次 TLS 握手（10 秒超时），返回其证书链，并按系统根证书加目标的 `ca_certificate` 校验；不受信任的证书链也照常返回。
- Responses：`200 OK` `{ tls, verify, chain: CertificateInfo[], verify_error, error }`（`http://` 上游时 `tls=false`、`chain=[]`；连不上时 `error` 给出原因）/ `400`（目标不是 HTTP）/ `404`。
- `CertificateInfo`：`{ subject, issuer, serial, not_before, not_after, subject_alt_names, sha256_fingerprint }`，叶证书在前。

#### `GET /admin/api/targets/:id/roles` — `get_target_roles` [OAS] — `200` `Role[]` / `404`。
#### `POST /admin/api/targets/:id/roles/:role_id` — `add_target_role` [OAS] — `201` / `409`。
#### `DELETE /admin/api/targets/:id/roles/:role_id` — `delete_target_role` [OAS] — `204` / `404`。

#### `GET /admin/api/targets/:id/role-accounts` — `get_target_role_accounts` [OAS]

- Responses：`200 OK` `{ role_id: uuid, account_id: i32 | null }[]` — 每个已绑定角色使用的登录账号（`null`：默认登录）。

#### `PUT /admin/api/targets/:id/roles/:role_id/account` — `set_target_role_account` [OAS]

- Body：`{ account_id: i32 | null }`（`null` 恢复默认登录）。
- Responses：`204` / `400 "The account is not bound to this target"` / `404`（该角色未绑定到目标）。
- 从目标解绑账号（`PUT /admin/api/targets/:id` 更新 `accounts`）时，使用该账号的角色会恢复为默认登录。

#### `GET /admin/api/targets/status` — `get_target_statuses` [OAS]

- Responses：`200 OK` `TargetStatusInfo[]` — 每个已检测目标最近一次的存活检测：`{ target_id: uuid, reachable: bool, latency_ms: i32 | null, error: string | null, checked_at: datetime }`。

#### `POST /admin/api/targets/check` — `check_targets` [OAS]

- Body：`{ target_ids: uuid[] }`（1 到 200 个；不存在的 id 跳过）。
- 对每个目标的 host:port 发起 TCP 连接（HTTP 目标取 URL 的主机和端口，默认 80/443），超时 3 秒，最多 16 个并发。不使用任何凭据，不创建会话或录像。错误为简短原因，如 `connection refused`、`connection timed out`、`host unreachable`、`no address configured`。
- 保存结果（覆盖上一次）并返回：`200 OK` `TargetStatusInfo[]` / `400`（为空或超过 200 个）。
- 定时检测：网关每分钟检测从未检测或距上次检测超过 `target_check_interval_hours` 的目标（`PUT /admin/api/parameters`；默认 24，`0` 关闭）。数据库锁定期间不运行。

### 2.6 目标组 (`target_groups.rs`)

- `GET /admin/api/target-groups` — `200 OK` `TargetGroup[]`（按 name）。
- `POST /admin/api/target-groups` — Body `{ name, description?, color?: BootstrapThemeColor }`：`201 Created` `TargetGroup` / `400 "name"` / `409 "Name already exists"`。
- `GET /admin/api/target-groups/:id` — `200` / `404`。
- `PUT /admin/api/target-groups/:id` — Body 同 create；重名走 `400`；`200` / `400` / `404`。
- `DELETE /admin/api/target-groups/:id` — 先把引用该组的目标 `group_id` 置 NULL 再删除；`204` / `404`。

### 2.7 角色 (`roles.rs`)

- `GET /admin/api/roles` — Query `search?`；`200` `Role[]`。
- `POST /admin/api/roles` — Body `{ name, description?, allow_file_transfer? }`（`allow_file_transfer` 缺省 `true`）；`201` `Role` / `400 "name"`。
- `GET /admin/api/role/:id` — `200` / `404`。
- `PUT /admin/api/role/:id` — Body 同 create，省略 `allow_file_transfer` 时保持不变；不能改 builtin admin；`200` / `403` / `404`。
- `DELETE /admin/api/role/:id` — 不能删 builtin admin；`204` / `403` / `404`。
- `GET /admin/api/role/:id/targets` — `200` `Target[]` / `404`。
- `GET /admin/api/role/:id/users` — `200` `User[]` / `404`。

### 2.8 共享账户 (`accounts.rs`)

#### `GET /admin/api/accounts` — `get_accounts` [OAS]

- Query：
  - `kind?: string`
  - `tag?: string` — 在序列化后的 JSON tags 上做 `"<tag>"` 子串匹配
  - `q?: string` — `name` 或 `description` 子串
  - `page?: u64`（默认 1，clamp ≥ 1）
  - `page_size?: u64`（默认 100，clamp 到 1..=500）
- Responses：`200 OK` `AccountSummary[]`（不带总数 / offset 包装）。

#### `POST /admin/api/accounts` — `create_account` [OAS]

- Body：`AccountCreate { kind, name, description?, credentials: object, tags?, clone_from? }`。
- `clone_from` 是同类型账号的 id：`credentials` 中留空的密钥或密码沿用该账号已存的值，这样与另一个账号共用密钥或密码的账号无需让密钥经过调用方即可创建。浏览器会话每次克隆都必须用 `confirmation.password` 或 `confirmation.otp` 确认，适用于其他账号写操作的免确认窗口对克隆无效（`400 "confirmation is required"`）。确认次数按来源账号限流。审计记录会注明来源账号。
- Responses：
  - `201 Created` `AccountSummary`。
  - `400` `"name is required"`。
  - `409` `"name already exists"`。
  - `422` `"the account to clone does not exist"` / `"the account to clone is of another kind"` / `"credentials must be a JSON object"` / `"credentials kind \"X\" does not match account kind \"Y\""` / `"invalid credentials for kind \"X\": ..."`。

#### `GET /admin/api/accounts/:id` — `get_account` [OAS]

- Responses：
  - `200 OK` `AccountDetail`（`AccountSummary` 平铺 + `credentials_schema: { kind, fields: { [name]: { present, sensitive } } }`，明文 secret 不返回）。
  - `404` / `422`（存储的凭据无法反序列化）。

#### `PUT /admin/api/accounts/:id` — `update_account` [OAS]

- Body：`AccountUpdate { name?, description?, credentials?, tags?, rotation_due_at?, clear_rotation_due_at? }`，每个字段独立可选；`credentials` 必须匹配现有 `kind`；`clear_rotation_due_at: true` 清空。
- Responses：`200` `AccountSummary` / `400 "name is required"` / `404` / `409 "name already exists"` / `422`（凭据校验错误）。

#### `DELETE /admin/api/accounts/:id` — `delete_account` [OAS]

- Responses：
  - `204` 已删除。
  - `404`。
  - `409` `AccountDeleteConflict { error: "account_in_use", reference_count: u32, references: AccountReference[] }`。

#### `GET /admin/api/accounts/step-up` — `get_account_step_up` [OAS]

- 当前浏览器会话的二次确认窗口。
- Responses：`200 OK` `{ valid_until: date-time | null }`；`null` 表示下一次敏感操作需要确认（API Token 调用始终为 `null`，它们免确认）。

#### `POST /admin/api/accounts/:id/reveal` — `reveal_account` [OAS]

- Summary：校验调用者身份后返回明文 `credentials`，并写审计日志（`account.credentials.reveal`，含 actor、reason、确认方式）。仅限有用户名的调用者（共享 admin token 返回 `401`）。按调用者每分钟 10 次、按调用者 + 账户每分钟 5 次限流；同一用户 120 秒内 OTP 确认只能使用一次。
- Request：`RevealConfirmation { reason?: string, password?: string, otp?: string }`；`reason` 可省略，提供时不超过 500 字符，`password` 与 `otp`（6 位数字）必须且只能提供其一。
- Responses：
  - `200 OK` `AccountReveal { credentials: AccountCredentials }`（全部 secret — one-time reveal），带 `Cache-Control: no-store`。
  - `400` 请求体不满足上述约束。
  - `401` 无用户名、确认失败或 OTP 重用。
  - `429` 超出限流。
  - `404` / `422`（存储的凭据无法解析）。

#### `GET /admin/api/accounts/:id/references` — `get_account_references` [OAS]

- Responses：`200 OK` `AccountReference[]` / `404`。

### 2.9 票据 (`tickets_list.rs`, `tickets_detail.rs`)

#### `GET /admin/api/tickets` — `get_tickets` [OAS]

- Responses：`200 OK` `Json<Ticket[]>`（`Ticket.secret` 为 `#[serde(skip)]`，不返回）。

#### `POST /admin/api/tickets` — `create_ticket` [OAS]

- Body：`CreateTicketRequest { username, target_name, expiry?: date-time, number_of_uses?: i16, description? }`。
- Responses：
  - `201 Created` `TicketAndSecret { ticket: Ticket, secret: string }`（`secret` — one-time reveal）。
  - `400` `Json<string>`：`username` / `target_name` 为空或不存在、用户在该目标上没有角色、`expiry` 不在未来，或 `number_of_uses` 小于 1。

#### `DELETE /admin/api/tickets/:id` — `delete_ticket` [OAS] — `204` / `404`。

#### `POST /admin/api/tickets/:id/rotate` — `rotate_ticket` [OAS]

- Summary：替换任意临时授权的密钥，效果同 `rotate_my_ticket`。
- Responses：`200 OK` `TicketAndSecret` / `404`。

用临时授权打开的会话带有其 id：`SessionSnapshot.ticket_id` 和 `ManagementSession.ticket_id`。`GET /admin/api/sessions` 支持 `ticket_id=<uuid>`（某个临时授权的会话）和 `via_ticket=true|false`。删除临时授权会清空其历史会话上的 id。

### 2.10 SSH 主机密钥与探测 (`ssh_keys.rs`, `known_hosts_list.rs`, `known_hosts_detail.rs`, `ssh_connection_test.rs`)

- `GET /admin/api/ssh/keys` — `200 OK` `Json<StoredSSHKey[]>`（`{ id, algorithm, public_key_openssh, fingerprint, created }`）。数据库中的主机密钥；永不返回私钥。登录 SSH 目标所用的密钥属于 `ssh-key` 账号（§6.7）或目标内联的 `private_key_pem`。
- `POST /admin/api/ssh/keys/generate` — 没有主机密钥时生成 Ed25519 和 RSA 主机密钥，并启动 SSH 监听；`200 OK` `Json<StoredSSHKey[]>`。
- `POST /admin/api/ssh/keys/import` — Body `ImportSSHKeyRequest { private_key_pem, passphrase? }`（OpenSSH 或 PKCS#8 PEM）；替换同算法的已存主机密钥并启动 SSH 监听，以解密后的形式保存（开启数据库加密时受其保护）；`200 OK` `Json<StoredSSHKey>` / `400` `Json<string>`（无法解析或解密私钥）。
- `GET /admin/api/tls/certificates` — `200 OK` `Json<ListenerCertificate[]>`（`{ listener: "admin" | "http" | "mysql" | "postgres", chain: CertificateInfo[], created, acme: { domains, last_attempt, last_success, last_error } | null }`），每个监听一项；管理后台使用明文 HTTP 时不返回 `admin`，监听还没有证书时 `chain` 为空。管理后台证书从文件读取，其他从数据库读取。从不返回私钥。
- `POST /admin/api/tls/certificates/:listener/generate` — 用新的自签证书（`external_host` 和 `localhost`）替换该监听的证书，并停用其 ACME；`200 OK` `Json<ListenerCertificate>` / `400`（管理后台未启用 TLS）。
- `PUT /admin/api/tls/certificates/:listener` — Body `ImportTLSCertificateRequest { certificate_pem, private_key_pem }`（PEM 证书链，叶证书在前，及其未加密私钥）；停用该监听的 ACME；`200 OK` `Json<ListenerCertificate>` / `400` `Json<string>`（PEM 无法解析或私钥与叶证书不匹配）。管理后台证书写入其文件。
- `PUT /admin/api/tls/certificates/:listener/acme` — Body `EnableAcmeRequest { domains: string[] }`（`*.example.com` 表示通配符）；保存域名并立即通过 DNS-01 申请证书；`200 OK` `Json<ListenerCertificate>` / `400` `Json<string>`（未配置 ACME、没有域名，或签发错误，错误同时记录在 `acme.last_error`）。后台任务每 12 小时检查一次，证书剩余不足 30 天或域名不一致时续期；失败后一小时内不自动重试。
- `DELETE /admin/api/tls/certificates/:listener/acme` — 停用该监听的 ACME，保留当前证书；`204`。
- `GET /admin/api/tls/acme` — `200 OK` `Json<AcmeSettingsResponse>`（`{ configured, directory_url, contact_email, ca_certificate_pem, dns_provider: "httpreq" | "acme-dns", dns_endpoint, dns_username, dns_password_set, dns_subdomain, propagation_delay_secs }`）；保存前返回默认值（Let's Encrypt、httpreq），`configured: false`。从不返回 DNS 密码。
- `PUT /admin/api/tls/acme` — Body `UpdateAcmeSettingsRequest`（字段相同，用 `dns_password` 代替 `dns_password_set`；省略则保留原密码）；`200 OK` / `400` `Json<string>`（directory 不是 https、地址无效、缺少密码或 acme-dns 子域名、等待时间不在 0–600 秒、CA PEM 无效）。修改 directory 或联系邮箱后，下次签发时会注册新的 ACME 账号。httpreq：`POST <endpoint>/present` 和 `/cleanup`，Body `{ fqdn: "_acme-challenge.<域名>.", value }`，HTTP Basic 认证；acme-dns：`POST <endpoint>/update`，请求头 `X-Api-User`/`X-Api-Key`，Body `{ subdomain, txt }`。
- `POST /admin/api/ssh/known-hosts` — Body `AddSshKnownHostRequest { host, port: i32, key_type, key_base64 }`；`200 OK` `Json<SSHKnownHost>`（同一主机、端口和密钥再次信任时返回已有条目）；密钥不是有效的 OpenSSH 公钥时 `400` `Json<String>`。已知主机页和 SSH 资产的「安全」标签页通过它添加密钥（「添加主机密钥」）。
- `GET /admin/api/ssh/known-hosts` — `200 OK` `Json<SSHKnownHost[]>`。
- `DELETE /admin/api/ssh/known-hosts/:id` — `204` / `404`。
- `POST /admin/api/ssh/check-host-key` — Body `{ host: string, port: u16 }`；`200 OK` `{ remote_key_type, remote_key_base64, fingerprint }`（`fingerprint` 为 `ssh-keygen -lf` 格式的 `SHA256:…`）/ `500 PlainText<string>`（人类可读错误链）。只读取主机密钥，不登录；即「添加主机密钥」对话框中的「从主机获取」。

### 2.11 日志、参数 (`logs.rs`, `parameters.rs`)

#### `POST /admin/api/logs` — `get_logs` [OAS]

- Body：`GetLogsRequest`：
  - `before?: date-time`、`after?: date-time`（如设了 `after`，按时间升序返回）
  - `limit?: u64`（默认 100）
  - `session_id?: uuid`
  - `username?: string` — 匹配日志行的 `username` 列
  - `search?: string` — 子串匹配 `text` / `username` / `values`
  - `target_name?: string` — 匹配会话 `target_snapshot.name`
- Responses：`200 OK` `Json<AuditLogEntry[]>`：`id`、`text`、`values`、`timestamp`、`session_id`、`username`，以及 `session` —— 该条目所属代理会话的上下文（`username`、`target`、`protocol`、`client_address`、`started`、`ended`），会话已不存在时为 `null`。
- SSH 主机密钥事件（`Host key is unknown`、`Host key accepted and trusted`、`Host key rejected`、`Host key does not match the trusted key`）带有 `host`、`port`、`key_type` 和收到密钥的 `SHA256:` `fingerprint`；不匹配事件另有 `known_key_type`。
- 只包含会话面的审计事件；管理操作见 `/admin/api/management-audit`。

#### `POST /admin/api/management-audit` — `get_management_audit` [OAS]

- Body：同 `GetLogsRequest`（`target_name` 非空时直接返回空数组）。
- Responses：`200 OK` `Json<AuditLogEntry[]>`（`session` 恒为 `null`），数据来自独立的 `management_audit` 表：每个有身份的管理写操作各有 `requested` / `completed` 两条（`values.event = "management.action"`），以及 `session.delete`、`account.credentials.reveal` 事件。
- 本接口与 `/admin/api/logs` 都是只读查询，虽然用 POST，但不会被管理审计记录。

#### `GET /admin/api/parameters` — `get_parameters` [OAS]

- Responses：`200 OK` `Json<ParameterValues>`：
  - `allow_own_credential_management: bool`
  - `rate_limit_bytes_per_second?: u32`（`null` 表示无限制）
  - `ssh_client_auth_publickey: bool`、`ssh_client_auth_password: bool`、`ssh_client_auth_keyboard_interactive: bool`
  - `minimize_password_login: bool`
  - `sql_console_rate_limit_per_user?: u32`、`sql_console_rate_limit_per_target?: u32`
  - `terminal_watermark_enabled: bool`
  - `site_title?: string`（`null` 表示使用内置标题 “Gated”）
  - `target_check_interval_hours: u32`（自动存活检测间隔小时数，`0` 关闭；默认 24）
  - `max_api_token_duration_seconds?: u32`（`null` 表示不限制）
  - `password_policy: PasswordPolicy` `{ min_length: u32, require_uppercase, require_lowercase, require_digits, require_special: bool }`（默认无要求）
  - `mfa_required: bool`（默认 `false`）
  - `login_protection: LoginProtectionParameters`（时长单位为秒）：`enabled: bool`（默认 `true`）、`ip_max_attempts: u32`（20）、`ip_window_seconds: u32`（900）、`ip_block_seconds: u32`（1800）、`ip_max_block_seconds: u32`（86400）、`user_max_attempts: u32`（10）、`user_window_seconds: u32`（3600）、`user_lockout_seconds: u32`（3600；`0` 表示直到管理员解除）

#### `PUT /admin/api/parameters` — `update_parameters` [OAS]

- Body `ParameterUpdate`：
  - 必填：`allow_own_credential_management`
  - 总会写：`rate_limit_bytes_per_second?`、`sql_console_rate_limit_per_user?`、`sql_console_rate_limit_per_target?`（`null` 清空）
  - 部分字段（缺省 = 保留旧值）：`ssh_client_auth_publickey?`、`ssh_client_auth_password?`、`ssh_client_auth_keyboard_interactive?`、`minimize_password_login?`、`terminal_watermark_enabled?`
  - `site_title?: string`：缺省保留旧值；去除首尾空白后为空则清除（恢复 “Gated”）；最多 64 个字符，不能包含控制字符。
  - `target_check_interval_hours?: u32`：0 到 168；缺省保留旧值。
  - `max_api_token_duration_seconds?: u32`：用户通过 `POST /api/profile/api-tokens` 自行创建的令牌的最长有效期；`0` 取消限制，缺省保留旧值。通过 `/admin/api/users/:user_id/api-tokens` 创建的令牌不受限制。
  - `password_policy?: PasswordPolicy`：缺省保留旧规则；`min_length` 为 0 到 128。规则对此后通过管理 API 与个人资料 API 设置的密码生效；已有密码不会重新检查，主机上的命令（`setup`、`create-user`、`recover-access`）不受其约束。
  - `mfa_required?: bool`：缺省保留旧值。开启后，每个用户都必须先绑定 OTP 设备才能使用网关（见 `docs/architecture/auth.zh-CN.md`“强制 MFA”），开启它的管理员本人也不例外。
  - `login_protection?: LoginProtectionParameters`：缺省保留旧值；提供时所有字段必填。次数 1 到 1000；统计周期 60 到 86400；`ip_block_seconds` 60 到 2592000；`ip_max_block_seconds` 从 `ip_block_seconds` 到 2592000；`user_lockout_seconds` 为 0 或 60 到 2592000。
- Responses：`201 Created`（变体 `Done`），空 body；`400` `Json<string>`（`site_title`、`target_check_interval_hours` 或 `login_protection` 的值不合法）。

#### 登录保护（`login_protection.rs`）[OAS]

- `GET /admin/api/login-protection/ip-blocks` — `200 OK` `Json<IpBlock[]>` `{ ip_address, block_count, blocked_at, expires_at }`：当前生效的地址封禁，最新的在前。
- `DELETE /admin/api/login-protection/ip-blocks/:ip` — 解除封禁并清除该地址的失败记录；`204` / `404`。
- `GET /admin/api/login-protection/user-lockouts` — `200 OK` `Json<UserLockout[]>` `{ username, locked_at, expires_at? }`（`expires_at: null` 表示直到手动解除）。
- `DELETE /admin/api/login-protection/user-lockouts/:username` — 解除锁定并清除该用户的失败记录；`204` / `404`。

### 2.12 OpenAPI 元数据

- `GET /admin/api/openapi.json`
- `GET /admin/api/playground`

### 2.13 浏览器登录会话 (`management_sessions.rs`)

浏览器登录会话保存在内存中的管理会话注册表里，不在 `sessions` 表中，重启后全部失效。

#### `GET /admin/api/management-sessions` — `get_management_sessions` [OAS]

- Responses：`200 OK` `ManagementSession[]`：`{ id: uuid, username: string, created: date-time, last_active: date-time, expires: date-time, current: bool }`（`expires` = `last_active` + 该会话的时长），按登录时间升序；`current` 表示调用者自己的会话。未完成登录的会话不列出。

#### `DELETE /admin/api/management-sessions/:id` — `revoke_management_session` [OAS]

- Responses：`204` 已撤销，该 cookie 在下一次请求时失效；`404` 不存在。

### 2.14 文件操作记录 (`file_records.rs`)

原生 SFTP（`origin: "sftp"`，录像名 `sftp`）与网页文件管理（`origin: "web"`，录像名 `web-files`）的文件操作都存为 `FileAudit` 录像（JSONL）。原生 SFTP 记录 `read` / `write`（含字节数）、`remove`、`rename`、`mkdir`、`rmdir`、`symlink`、`setstat`；列目录与 stat 不记录。通道关闭时仍未关闭的文件以失败记录。角色不允许文件传输时，`sftp` 子系统请求被拒绝并记一条审计日志。

#### `GET /admin/api/file-records` — `get_file_records` [OAS]

- Query：`session_id? / username? / target_id? / origin? / operation? / from? / to?`（RFC 3339）`/ q?`（路径子串，大小写不敏感）`/ limit?`（默认 100）`/ offset?`。
- Responses：`200 OK` `{ items: FileRecord[], total, offset, limit }`，按时间倒序；时间格式错误 `400`。`FileRecord { timestamp, session_id, target, target_id?, user_id?, username?, origin, operation, path, new_path?, bytes?, success, error? }`。

### 2.15 更新与重启 (`system.rs`)

通过 lode 的 `$LODE_DIR/state.json` 与托管进程通信（`crates/gated-core/src/lode.rs`）：读取 lode 写入的状态，写入 `check_nonce` / `target` / `restart_nonce` 请求（持 `state.json.lock` 读改写，保留 lode 的字段）。是否被托管由环境变量 `LODE_DIR` + `LODE_INSTANCE` 判断；未托管时写操作一律 `409`。

#### `GET /admin/api/system/update` — `get_update_status` [OAS]

- Response 200：`UpdateStatus { supervised, instance?, current?, last_good?, available?, status?, last_check?, last_error?, checked_nonce, check_error?, lode? }`。`last_good` 为最近一次正常运行的版本；`lode` 为托管它的 lode 的 `{ version, commit?, features[] }`（lode 0.3.0 及以上）。`supervised = false` 时其余字段为空。`instance` 每次启动都会变化，前端据此判断重启完成。

#### `POST /admin/api/system/update/check` — `check_for_update` [OAS]

- 递增 `check_nonce`。Response `202` `{ nonce }`：`checked_nonce` 达到 `nonce` 即检查完成，`check_error` 为失败原因，否则 `available` 为可用版本（无则已是最新）；`409` 未托管。

#### `POST /admin/api/system/update` — `apply_update` [OAS]
#### `POST /admin/api/system/restart` — `restart_gateway` [OAS]

- Body `LifecycleRequest { version?, password?, otp?, reason? }`；`version` 仅更新使用，缺省为 `available`。浏览器会话需要二次确认（同共享账户，15 分钟滑动窗口内可省略），API Token 免确认。
- 更新写入 `target`，重启递增 `restart_nonce`，各写一条 `system.update` / `system.restart` 管理审计。
- Responses：`202`；`400` 需要确认或没有可用更新；`401` 确认失败；`409` 未托管；`429` 确认过于频繁。

### 2.16 命令控制 (`command_acl.rs`, `command_review.rs`, `command_records.rs`)

默认关闭：没有规则时一切放行。详见 `docs/design/command-control.md`。

#### `GET /admin/api/command-acl-rules` — `get_command_acl_rules` [OAS]

- Responses：`200 OK` `CommandAclRule[]`。

#### `POST /admin/api/command-acl-rules` — `create_command_acl_rule` [OAS]
#### `PUT /admin/api/command-acl-rule/:id` — `update_command_acl_rule` [OAS]

- Body `CommandAclRuleRequest { name, enabled?（默认 true）, priority（小者先评估）, protocol: ssh|mysql|postgres|any, match_type: regex|keyword, pattern, action: allow|deny|review, target_id?（null = 所有目标）, role_id?（null = 所有角色）, description? }`。
- Responses：创建 `201`、更新 `200` 返回 `CommandAclRule`；`400` `Json<string>`（必填字段为空、枚举值非法或正则无法编译）；更新时 `404`。

#### `GET /admin/api/command-acl-rule/:id` — `get_command_acl_rule` [OAS]
#### `DELETE /admin/api/command-acl-rule/:id` — `delete_command_acl_rule` [OAS]

- Responses：`200 OK` `CommandAclRule` / `204` 已删除 / `404`。

#### `GET /admin/api/command-reviews` — `get_command_reviews` [OAS]

- 等待审批的命令（命中 `action=review` 规则时 SSH 会话暂停）。
- Responses：`200 OK` `CommandReviewItem[]`：`{ id, session_id?, user_id?, username?, target_id?, target_name, origin, command, acl_rule_id?, acl_rule_name?, requested_at }`。

#### `POST /admin/api/command-review/:id/approve` — `approve_command_review` [OAS]
#### `POST /admin/api/command-review/:id/reject` — `reject_command_review` [OAS]

- 放行或拒绝，暂停的会话随即继续。
- Responses：`200` / `404`（已处理、已超时或不存在）。

#### `GET /admin/api/command-records` — `get_command_records` [OAS]

- 合并 shell 命令审计与 SQL 审计。Query：`session_id? / user_id? / username? / target_id? / source?`（`shell`|`sql`）`/ from? / to?`（RFC 3339）`/ q?`（命令文本子串，大小写不敏感）`/ limit?`（默认 100）`/ offset?`。
- Responses：`200 OK` `{ items: CommandRecord[], total, offset, limit }`，按时间倒序；shell 记录带 `origin`、`acl_action`、`acl_rule_id`、`acl_rule_name`、`outcome`，SQL 记录带 `success`、`error`。`400` 时间格式错误。

---

## 3. 加密 / 解锁管理（前缀 `/api/admin/encryption`）

非 OpenAPI 路由，由 `crates/gated-admin/src/http_service/api/encryption.rs` 直接处理；同时也由解锁前的最小 HTTP 服务暴露。`/init` 与 `/unlock` 共享一个 `governor` 按客户端 IP 限速：**每分钟 5 次**。超限响应 `429 Too Many Requests` 体 `{ "code": "rate_limited", "message": "Too many attempts", "retry_after": 60 }`。

#### `GET /api/admin/encryption/lock-status` — `lock_status`

- Auth：无。
- Response 200：`{ status: "disabled" | "uninitialized" | "locked" | "unlocked" | "error", db_ready: bool, retry_after: null }`。

#### `GET /api/admin/encryption/status` — 同 `lock-status`（注册的别名）

#### `POST /api/admin/encryption/init` — `init`

- Auth：bootstrap token（一次性，启动时随机生成，打印在控制台上或写入数据目录）；按 IP 限速。数据库中还没有用户时，令牌在加密初始化后继续有效，用于首次初始化（§3.1）。
- Body：`{ bootstrap_token: string, master_password: string }`。
- Responses：
  - `201` `{ "status": "unlocked", "plaintext_backup": string | null }`。对已有明文 SQLite 数据库完成迁移时，`plaintext_backup` 为服务器上保留的未加密副本路径（同时写一条 `encryption_plaintext_backup_retained` 审计日志），运维确认后需手动删除。
  - `409` `encryption_disabled` / `already_initialized` / `database_detection_failed` / `database_not_plaintext` / `init_failed`。
  - `403` `forbidden`（token 不匹配或服务端没有 token）。
  - `401` `unauthorized`（设置 DEK 后打开加密 DB 失败；runtime 已回到 locked，DB 已关闭）。
  - `429` `rate_limited`（`retry_after: 60`）。

#### `POST /api/admin/encryption/unlock` — `unlock`

- Auth：仅需 master password；按 IP 限速。
- Body：`{ master_password: string }`。
- Responses：
  - `200` `{ "status": "unlocked" }`。
  - `409` `encryption_disabled` / `invalid_state`。
  - `401` `unauthorized`（密码错误或解锁后打开 DB 失败）。
  - `429` `rate_limited`。

#### `POST /api/admin/encryption/lock` — `lock`

- Auth：必须是 admin。`401`/`403` 返回空 body。
- Responses：`200` `{ "status": "locked" }` / `409` `encryption_disabled` / `invalid_state` / `401` / `403`。

#### `POST /api/admin/encryption/rekey-master` — `rekey_master`

- Auth：admin。
- Body：`{ old_password: string, new_password: string }`。
- Responses：
  - `200` `{ "status": "unlocked" }`。
  - `409` `encryption_disabled` / `invalid_state`。
  - `401` `unauthorized`（旧密码错）/ `401`/`403`（缺少 / 非 admin 鉴权）。

### 3.1 首次初始化（前缀 `/api/admin/setup`）

非 OpenAPI 路由，由 `crates/gated-admin/src/http_service/api/setup.rs` 处理。数据库打开后可用（开启加密时需先解锁）。初始化注册第一个管理员账号；一旦存在任何用户即拒绝执行。SSH 密钥单独生成或导入（§2.10）。

#### `GET /api/admin/setup/status`

- Auth：无。
- Response 200：`{ needs_setup: bool }`（数据库中没有用户时为 `true`）；数据库未打开时 `423` `db_locked`。

#### `POST /api/admin/setup/init`

- Auth：Body 中的 bootstrap token，或 `X-Gated-Token` 中的 `--enable-admin-token` 令牌。按 IP 限速（每分钟 5 次）。
- Body：`{ bootstrap_token?: string, username: string, password: string }`。
- Responses：
  - `201` `{ "status": "ok" }`：用户已创建并拥有内置 admin 角色，bootstrap token 被删除。
  - `409` `already_initialized`（已存在用户）。
  - `403` `forbidden`（没有有效令牌）。
  - `400` `invalid_request`（用户名或密码为空）。
  - `423` `db_locked`、`429` `rate_limited`。

---

## 4. 观测 / 健康检查（独立监听端口；仅当 `metrics.enable = true` 时挂载）

#### `GET /metrics` — `metrics_endpoint`

- 无鉴权（依赖 loopback 绑定 / 网络策略）。
- `200 OK` Prometheus 文本暴露格式（`Content-Type: text/plain; version=0.0.4`）。

#### `GET /healthz` — `healthz_endpoint`

- 无鉴权；也挂载在主 HTTP 端口与解锁前的最小 HTTP 服务上。
- `200 OK` 文本 `ok`。

#### `GET /readyz` — `readyz_endpoint`

- Summary：跑 `deep_check`（`skip_lookups: true`，因此跳过 SSO 探测），1500 ms outer timeout。
- Status：`ok`/`warn` → `200`；`fail` → `503`。
- Body — `DeepHealthReport`：

  ```json
  {
    "status": "ok" | "warn" | "fail",
    "generated_at": "<RFC3339 UTC>",
    "checks": [
      { "name": "<id>", "status": "ok" | "warn" | "fail", "message": "<optional>" }
    ]
  }
  ```

  内置 check：
  - `db.ping` — 700 ms 内 `SELECT 1`。
  - `db.migrations` — 700 ms；有待执行迁移 → `fail`，message `"<N> pending migration(s): <names>"`。
  - `db.tx_roundtrip` — 700 ms 内 `BEGIN`+`COMMIT`。
  - `tls.cert` — 解析 `admin.certificate`；`admin.tls = false` 时 ok（`"HTTPS disabled — no cert to check"`）。`< 7 天` → warn；过期 / 不可读 / 不可解析 → fail；否则 ok（`"valid for <N> day(s)"`）。
  - `deep_check` — 仅在 outer timeout 触发时合成单条 fail，message `"deep check exceeded 1500ms guard"`。

---

## 5. 静态资源 / SPA

- `/ui/*` — 内嵌前端 (`gated-web` Assets)。
- `/` — 顶层 catchall（登录前页面、错误页等）。

---

## 6. 共享 Schemas

### 6.1 鉴权相关

#### `AuthStateDescription`

```
{
  id: string,                              // AuthState 的 uuid
  protocol: string,                        // "HTTP" | "SSH" | "MySQL" | "PostgreSQL" | "Kubernetes"
  address: string | null,                  // 来源 IP（如有）
  started: date-time,
  state: ApiAuthState,
  identification_string: string            // 4 字符大写 hex，作为浏览器审批确认码
}
```

#### `ApiAuthState`

`NotStarted | Failed | PasswordNeeded | OtpNeeded | SsoNeeded | WebUserApprovalNeeded | PublicKeyNeeded | Success`。

选择顺序 `PREFERRED_NEED_CRED_ORDER`：`PublicKey, Password, Totp, Sso, WebUserApproval`。

#### `LoginRequest` / `LoginFailureResponse` / `OtpLoginRequest`

- `LoginRequest { username: string, password: string }`
- `LoginFailureResponse { state: ApiAuthState }`
- `OtpLoginRequest { otp: string }`

#### `SsoProviderDescription` / `StartSsoResponseParams` / `StartSloResponseParams` / `ReturnToSsoFormData`

- `SsoProviderDescription { name: string, label: string, kind: "Google" | "Apple" | "Azure" | "Custom" }`
- `StartSsoResponseParams { url: string }`、`StartSloResponseParams { url: string }`
- `ReturnToSsoFormData { code?: string }`

#### 会话 Cookie

名称 `gated-http-session`。`Secure` = `admin.tls`；`Max-Age` = `admin.cookie_max_age`，会话使用期间会重发；`Domain` 取 `admin.cookie_domain` 或派生的 `.<external_host>`，本地 / 裸 IP 时由 `CookieHostMiddleware` 自动剥离。

### 6.2 实例 / 目标

#### `Info` / `PortsInfo` / `SetupState`

```
Info {
  version: string | null,                  // gated_version()，未鉴权时 null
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

`BootstrapThemeColor` ∈ `"primary" | "secondary" | "success" | "danger" | "warning" | "info" | "light" | "dark"`。

### 6.3 用户与角色

#### `User`

```
{
  id: uuid,
  username: string,
  description: string,
  require?: UserRequireCredentialsPolicy,  // serde 字段名 "require"，Rust 字段是 credential_policy
  rate_limit_bytes_per_second: number | null
}
```

#### `UserRequireCredentialsPolicy`

每个协议字段都 `Option<Vec<CredentialKind>>`，缺省时不出现：

```
{ http?: CredentialKind[], kubernetes?: CredentialKind[], ssh?: CredentialKind[],
  mysql?: CredentialKind[], postgres?: CredentialKind[] }
```

`CredentialKind` 序列化值（lowercase）：`"password" | "publickey" | "certificate" | "otp" | "sso" | "web"`。

#### `Role`

`{ id: uuid, name: string, description: string, allow_file_transfer: bool }`。`allow_file_transfer` 控制该角色所授目标上的原生 SFTP 与网页文件管理，不影响终端。

### 6.4 凭据

```
ExistingPasswordCredential       { id: uuid }
NewPasswordCredential            { password: string }                               // secret — write-only

ExistingPublicKeyCredential      { id, label, date_added?, last_used?,
                                   openssh_public_key, fingerprint? }
NewPublicKeyCredential           { label: string, openssh_public_key: string }

ExistingOtpCredential            { id: uuid }
NewOtpCredential                 { secret_key: byte[] }                             // 仅 admin 面；secret — write-only
ConfirmOtpCredential             { otp: string }                                    // 用户面两步绑定的确认

ExistingSsoCredential            { id: uuid, provider: string | null, email: string }
NewSsoCredential                 { provider?: string | null, email: string }

ExistingCertificateCredential    { id, label, date_added?, last_used?, fingerprint } // sha256 hex
IssueCertificateCredentialRequest{ label: string, public_key_pem: string }
IssuedCertificateCredential      { credential: ExistingCertificateCredential,
                                   certificate_pem: string }                        // secret — one-time reveal
UpdateCertificateCredential      { label: string }
```

注：用户面的 `ExistingPublicKeyCredential` 额外包含 SHA256 `fingerprint`（存储的公钥无法解析时为空）；admin 面返回的版本不含该字段。

#### API Token

```
ExistingApiToken { id: uuid, user_id?: uuid, label, created: date-time, expiry: date-time }
NewApiToken      { label: string, expiry: date-time }
TokenAndSecret   { token: ExistingApiToken, secret: string }                        // secret — one-time reveal
```

### 6.5 票据

```
Ticket {                                  // admin 视角，secret 字段不序列化
  id: uuid, username, description, target,
  uses_left?: int16, expiry?: date-time, created: date-time
}
CreateTicketRequest { username, target_name, expiry?, number_of_uses?: i16, description? }
TicketAndSecret     { ticket: Ticket, secret: string }                              // secret — one-time reveal

ExistingProfileTicket  { id, target, description, uses_left?, expiry?, created }
NewProfileTicket       { target_name, expiry?, number_of_uses?: i16, description? }
ProfileTicketAndSecret { ticket: ExistingProfileTicket, secret: string }            // secret — one-time reveal
```

### 6.6 目标

#### `Target`（admin 列表 / 详情）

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

`TargetOptions` 变体（按 `kind` 平铺到外层）：

- `ssh` — `TargetSSHOptions { host, port: u16=22, username="root", allow_insecure_algos?: bool, auth: SSHTargetAuth }`
- `http` — `TargetHttpOptions { url, tls: Tls, ca_certificate?: secret, upstream_auth: UpstreamAuth, flavor: "generic" | "kubernetes" }`
- `mysql` — `TargetMySqlOptions { host, port: u16=3306, username="root", password?: secret, tls, default_database_name?, readonly: bool }`
- `postgres` — `TargetPostgresOptions { host, port, username, password?: secret, tls, idle_timeout?, default_database_name?, readonly }`

  `readonly` 在所有路径上生效。SQL 控制台只接受单条读语句（`validate_readonly_sql`，按目标引擎的引号与注释规则做词法分析），并在 `READ ONLY` 事务中执行。原生代理把上游会话置为只读事务模式（MySQL/MariaDB 使用 `SET SESSION TRANSACTION READ ONLY`，并在 `COM_RESET_CONNECTION` 后重新设置；PostgreSQL 在启动参数中加入 `default_transaction_read_only=on`），并拒绝会解除该模式或绕过它写入的语句：`READ WRITE`、各 `*_read_only` 变量、`set_config`、`RESET`、`DISCARD`、`DO`、`PREPARE`、`SET GLOBAL`/`PERSIST`、`INTO OUTFILE`/`DUMPFILE` 以及服务器管理语句（MySQL 错误码 `1792`，PostgreSQL SQLSTATE `25006`）。这只是防护栏：执行动态 SQL 的服务端函数，或 `dblink_exec` 这类带副作用的 PostgreSQL 函数不会被拦截。需要硬性保证时，请为上游账户只授予只读权限。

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

inline secret 在 list/read 端点会被清空（不会泄漏明文）；未绑定账号时用户名与认证方式保留。

#### `TargetGroup`

`{ id: uuid, name, description, color: BootstrapThemeColor | null }`。

#### `SSHKnownHost`

`{ id: uuid, host: string, port: i32, key_type: string, key_base64: string }`。

### 6.7 共享账户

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

`AccountCredentials`（discriminator `kind` kebab-case）：

- `ssh-password { username, password: secret }`
- `ssh-key { username, private_key_pem: secret, passphrase?: secret }` — `username` 可以为空（写入时可省略），此时使用资产上的用户名，资产也为空时使用 gated 登录用户的用户名。创建/更新时可用 `generate: "ed25519" | "rsa"` 代替私钥，由服务器生成私钥（私钥不离开服务器）；`private_key_pem` 必须能用 passphrase 解析，否则 `422`；粘贴时丢失或被替换的换行（变成空格、整段一行、带缩进、只有 CR 或字面 `\n`）会在解析和保存前修复。`credentials_public` 额外包含派生的 `public_key_openssh` 和 SHA256 `fingerprint`。
- `db-password { engine: "mysql"|"postgres", username, password: secret }`
- `k8s-token { token: secret, ca_pem?: secret, namespace? }`
- `k8s-client-cert { client_certificate_pem, client_private_key_pem: secret, passphrase?: secret, ca_pem?: secret, namespace? }`
- `http-headers { headers: { name, value: secret, sensitive?: bool }[] }`

明文 secret 仅在 `POST /admin/api/accounts/:id/reveal` 中返回。

### 6.8 会话与录像

```
SessionSnapshot {
  id: uuid, username?: string, target?: Target | null,
  started: date-time, ended?: date-time, ticket_id?: uuid, protocol: string
}
Recording {                                // 数据库实体；OAS 名 "Recording"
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

### 6.9 SQL 控制台

```
SchemaList   { schemas: string[], default_schema?: string, readonly: bool, kind: "MySql"|"Postgres" }
TableList    { tables: { name, type: string }[] }                                    // Rust kind→"type"
ColumnList   { columns: { name, data_type, nullable, primary_key }[] }
QueryRequest { sql, limit?: i64, console_session_key?: string }
QueryResponse{
  columns: { name, type_name }[], rows: any[][],
  rows_affected: u64 | null, truncated, elapsed_ms: u64, limit: i64,
  statement_kind: "SELECT"|"SHOW"|"EXPLAIN"|"DESCRIBE"|"INSERT"|"UPDATE"|"DELETE"|"CREATE"|"ALTER"|"DROP"|"TRUNCATE"|"OTHER"|"UNKNOWN"
}
ErrorBody    { error: string }                                                       // 所有 DbError 的 body
```

`DbError` 的 HTTP 状态：`400 / 401 / 403 / 404 / 429 / 500 / 502`。`429` 带 `Retry-After` 头。

### 6.10 终端 WebSocket 帧

| Opcode | 方向 | 适用端点 | Payload |
|---|---|---|---|
| `0x00` `MSG_TERMINAL_DATA` | 双向 | ssh / mysql / postgres | 原始字节 |
| `0x01` `MSG_RESIZE` | client → server | ssh (u32) / mysql / postgres (u16) | `{ cols, rows }` |
| `0x02` `MSG_STATUS` | server → client | 全部 | `{ status, message, details? }`（`details` 仅 `connected`） |
| `0x03` `MSG_HOST_KEY_VERIFY` | 双向 | 仅 ssh | server → client `{ status:"host_key_verify", algorithm, key_base64, fingerprint, host, port }`；client → server `{ accepted: bool }`，60 s 超时 |

### 6.11 管理面其它

```
LogEntry         { id, text, values: JsonValue, timestamp, session_id, username? }
ParameterValues  { allow_own_credential_management, rate_limit_bytes_per_second?: u32,
                   ssh_client_auth_publickey, ssh_client_auth_password,
                   ssh_client_auth_keyboard_interactive, minimize_password_login,
                   sql_console_rate_limit_per_user?: u32, sql_console_rate_limit_per_target?: u32,
                   terminal_watermark_enabled, site_title?: string, target_check_interval_hours: u32 }
ParameterUpdate  // 同上，但 ssh_*、minimize_password_login、terminal_watermark_enabled、site_title、target_check_interval_hours 可缺省（保留旧值）
SSHKey           { kind: string, public_key_base64: string }
PaginatedResponse<T> { items: T[], total: u64, offset: u64 }                         // limit 不回显
```

### 6.12 健康检查

```
DeepHealthReport { status: "ok"|"warn"|"fail", generated_at, checks: DeepHealthCheck[] }
DeepHealthCheck  { name: string, status: "ok"|"warn"|"fail", message?: string }
```

Roll-up：任一 `fail` → `fail`；否则任一 `warn` → `warn`；否则 `ok`。

<!-- BEGIN GENERATED OPERATION INDEX: bun run openapi -->

## 7. OpenAPI 操作索引

由 `bun run openapi` 从 Rust 源码导出的 OpenAPI 契约生成，请勿手工编辑；CI 通过 `bun run openapi --check` 校验。请求与响应结构以 `web/scripts/openapi/*.snapshot.json` 为准。

### 用户面 `/api`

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

### 管理面 `/admin/api`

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
