# Maple v2 Public API

The Maple v2 API is the public, documented, stability-committed HTTP surface for customer-stable Maple resources and workflows. It follows Stripe's API design: resource-oriented URLs, prefixed object IDs, uniform list/error envelopes, and scoped keys. It departs from Stripe's v1 mechanics where those are legacy (JSON PATCH updates instead of form-encoded POST, ISO-8601 timestamps instead of epoch seconds).

The **executable contract is the spec**: `MapleApiV2` in `packages/domain/src/http/v2/` (an Effect `HttpApi`). OpenAPI is derived from it automatically and served as an interactive reference at **`/v2/docs`**. This document holds the design guidelines every v2 contract file must follow, plus the roadmap for the full surface.

## Architecture: two tiers

| Tier           | Transport                                     | Consumers                            | Docs                                 | Stability                                    |
| -------------- | --------------------------------------------- | ------------------------------------ | ------------------------------------ | -------------------------------------------- |
| **Public API** | `MapleApiV2` HttpApi at `/v2/...`             | Customers, agents/MCP, the dashboard | `/docs`, `/v2/docs` (OpenAPI/Scalar) | Committed; changes are additive or versioned |
| **Internal**   | `MapleInternalApi` HttpApi at `/internal/...` | The dashboard only                   | none (private)                       | None; changes freely                         |

Dashboard-only operations belong in the internal tier: billing checkout/portal, demo seeding, applying an investigation conversation's approved proposal, digest subscription, saved explorer views, AI-triage settings, raw warehouse queries, the error-issue workflow (transitions, comments, leases, escalation policy), integration and code-review settings, organization setup, and BYO ClickHouse configuration. Its groups use `SessionAuthorization`, which refuses API keys, and never appear in the public OpenAPI. Everything else is public API, and the dashboard consumes the same `/v2` endpoints customers do.

There is no v1 API. What remains under `/api/...` is version-neutral and never moves: the `MapleApi` HttpApi (CLI device login and session, MCP OAuth consent, password login, the unauthenticated plan catalog, email unsubscribe), which installed CLIs and other clients we cannot redeploy call by URL, plus raw `HttpRouter` routes for OAuth callbacks, webhook receivers, and worker-to-worker endpoints. New surface goes to v2 or `/internal`, never to `/api`. The retirement history is in [`http-api-migration.md`](http-api-migration.md).

### Integration endpoints: which tier

Integrations are the one family split across tiers, so the rule is explicit. **The OAuth handshake itself is never an API group in either tier**: the provider redirects a _browser_, so the callback is a raw `HttpRouter` route in `apps/api/src/routes/` that ends in a 302 back to the web app (see `apps/api/src/routes/chat-integration.http.ts`). What lands in an API group is the surrounding control surface: status, begin-install, uninstall, and provider resource lookups.

That control surface is public v2 when a **public v2 resource depends on it**, and internal otherwise. Chat connectors qualify: `/v2/alerts/destinations` accepts `type: "chat"` with a `workspace_id` and a `channel_id`, and the connector's credential never leaves the server, so `GET /v2/integrations/chat_workspaces/{id}/destinations` is the only way any caller (customer, agent, or the dashboard) can discover a valid channel id. Withholding it would ship a public destination type nobody outside the dashboard could construct. The rest of the chat group comes along because splitting one provider across two tiers costs more than it buys; `install` is browser-oriented, since a headless caller cannot finish the redirect, and takes a signed-in person: an API key is refused.

Within that group the role requirement is not uniform. Install, settings, unlink and the destinations listing require a role that manages integrations (org admin or engineer); the connector list does not, because the dashboard renders link state for every member. The destinations listing is gated because it lists channels the bot can reach, which is workspace membership information rather than Maple state.

PlanetScale was the first promotion under that rule, and it shows what "a public dependency" means in practice: infrastructure-as-code setups drive `POST /v2/integrations/planetscale/metrics_token`, and a scripted caller needs a scoped API key, which only v2 has. That is the one step the OAuth flow cannot cover, because PlanetScale's metrics endpoints authenticate with service tokens instead of OAuth bearers. Once one operation of a provider is public the rest follows: splitting one provider across two tiers costs more than it buys, so the whole surface moved (status, connect, organization binding, disconnect, inventory, webhook config, query insights, events). The role split matches the chat group's: `status`, `databases`, `query_insights`, and `events` are ungated because the dashboard and service map render them for every member; everything that writes, plus `organizations` and `webhook_config`, requires a role that manages integrations (org admin or engineer). `connect` takes a signed-in person: an API key is refused. `webhook_config` carries the signing secret, so a scoped key needs `integrations:write` for it although it is a GET, and a read that returns the secret is recorded in the audit log.

Google Cloud started on v2 for the same reason: there is no OAuth, so the whole setup is scriptable. A caller creates a connector for a project, a folder or an organization with a scoped key, chooses whether it forwards logs and whether Maple may read metrics and resources, and runs the returned `gcloud` script. The script tells Maple what it applied, which `status` returns as `applied_logs_enabled` and `applied_metrics_enabled`, so a caller can see within seconds that the run finished. `setup_scripts` takes `application_logs`, the runtimes (`cloud_run`, `cloud_functions`, `app_engine`, `gke`) whose stdout and stderr the log sink forwards; platform, request and audit logs are forwarded either way. Omitted, an existing sink keeps its filter and a new one forwards all but `gke`, because instrumented workloads already send theirs over OTLP; given, the script sets the filter to exactly that list. `status` is ungated; creating, updating and deleting connectors and `setup_scripts` (it carries the push secret, and is a POST so a read-scoped key cannot fetch it) require a role that manages integrations (org admin or engineer). A `setup_scripts` render is recorded in the audit log. What a connector discovers is not public yet: the resource inventory (`/internal/integrations/gcp/resources`) and the per-service metric tables (`/internal/query-engine/gcp-infra-*`) serve only the Infrastructure page while their contracts settle.

Cloudflare, GitHub, and Railway live on the internal `integrations` group (`/internal/integrations`) with no v2 counterpart. They predate v2 and nothing public depends on them. Per the rule above, each gets promoted individually if something does. Scope families are derived mechanically from the first path segment under `/v2`, so every provider mounted at `/v2/integrations/<provider>` shares the `integrations:read` / `integrations:write` family.

Two things never move with a provider, no matter how much of it is promoted: the OAuth **callback** and any webhook **receiver**. Both are raw `HttpRouter` routes under `/api/…` serving a browser redirect or a provider POST, and a receiver URL is already registered in the provider's settings. So `POST /v2/integrations/planetscale/connect` still mints a `/api/integrations/planetscale/callback` URL, and `webhook_config` still reports a `/api/…` receiver. That is the intended end state.

## Conventions

### URLs and methods

Resources are snake_case plural nouns directly under `/v2`:

```
GET    /v2/api_keys              list
POST   /v2/api_keys              create
GET    /v2/api_keys/{id}         retrieve
DELETE /v2/api_keys/{id}         revoke (returns the final object)
POST   /v2/api_keys/{id}/roll    non-CRUD verbs are sub-resource POSTs
POST   /v2/traces/search         complex reads are POST .../search
```

### Object IDs

Every v2 object has a prefixed public ID (`key_4CzLmR…`, `dash_…`, `alrt_…`). Public IDs are opaque; internally they are a reversible base58 encoding of the internal ID, computed at the API boundary in `packages/domain/src/http/v2/public-id.ts`, which also holds the prefix registry (`PublicIdPrefixes`, the source of truth). No database migration: rows keep their raw UUIDs / internal strings.

Prefixes: `key` (API key), `ingk` (ingest key), `dash` (dashboard), `dbv` (dashboard version), `dshr` (dashboard share), `dtpl` (dashboard template), `alrt` (alert rule), `dest` (alert destination), `inc` (alert incident), `aflow` (alert flow), `afrun` (alert flow run), `evt` (alert delivery event), `actor` (actor), `alog` (audit log entry), `einc` (error incident), `iss` (error issue), `inv` (investigation), `anom` (anomaly incident), `scrp` (scrape target), `upm` (uptime monitor), `stp` (status page), `stc` (status page component), `sti` (status page incident), `stu` (status page incident update), `rec` (recommendation), `amap` (attribute mapping), `srep` (session replay), `mdev` (mobile device), `chatw` (chat workspace), `afb` (agent feedback), `gcpc` (Google Cloud connector), `mcpc` (MCP OAuth connection), `dcred` (device credential), `dsrc` (data source), `smap` (source map file), and `log` (synthetic log identity); `we` is reserved for webhooks.

Exception: Clerk-issued `org_…` / `user_…` IDs are already prefixed public IDs and pass through unchanged.

A malformed or wrong-prefix ID fails request decoding and returns an `invalid_request_error`.

### Wire format

- **snake_case** JSON field names everywhere (`key_prefix`, `created_at`).
- Every resource carries **`object`** (`"api_key"`, `"dashboard"`, `"list"`, …).
- **Timestamps are ISO-8601 UTC strings** (`2026-07-15T12:34:56.000Z`).
- Nullable fields are explicit `null`, not omitted.

### Lists and pagination

Every list endpoint accepts `limit` (1–100, default 20) and an opaque `cursor`, and responds with the list envelope:

```json
{
	"object": "list",
	"data": [{ "...": "..." }],
	"has_more": true,
	"next_cursor": "off_1k"
}
```

`next_cursor` is `null` on the last page. Cursors are opaque: clients must not parse them. (Endpoints backed by keyset pagination and endpoints backed by materialized arrays use different cursor payloads; the wire contract is identical.)

Offset-backed endpoints fetch `limit + 1` rows from their backing store to determine `has_more`; they do not load a fixed history window and paginate it in memory. Every ordering has a deterministic tie-breaker.

### Errors

Every error response body uses this envelope:

```json
{
	"error": {
		"_tag": "@maple/http/investigations/InvestigationNotFoundError",
		"type": "not_found_error",
		"code": "investigation_not_found",
		"title": "Investigation not found",
		"message": "No such investigation.",
		"retryable": false,
		"recovery": "none",
		"param": "id"
	}
}
```

- `type` is closed: `invalid_request_error` (400), `authentication_error` (401), `payment_error` (402), `permission_error` (403), `not_found_error` (404), `conflict_error` (409), `rate_limit_error` (429), `api_error` (500/502/503/504).
- `_tag` is required and is the stable semantic identity of the failure. Maple clients branch on it directly. Each operation's OpenAPI response is an `anyOf` of the literal tags that operation can actually return; `_tag: string` and generic status-family schemas are not valid endpoint contracts. Adding a new safe, documented tag is preferable to collapsing distinct failures into a generic unavailable/not-found error. Errors created at the v2 boundary use an explicit `defineV2Error` definition whose constructor and literal-tag schema cannot drift apart.
- `code` is a compact presentation category (`api_key_not_found`, `alert_destination_in_use`, `integration_upstream_error`, `parameter_invalid`, …). Several semantic tags may share a code, and a code may change when errors are regrouped. Clients that need exact branching use `_tag`.
- `title` and `message` are safe, human-readable presentation copy. `retryable` says whether the same logical request can plausibly succeed later without correcting its input; automatic mutation replay still requires an idempotency key. `recovery` is one of `none`, `fix_request`, `reauthenticate`, `request_access`, `reconnect`, `refresh`, `retry`, or `contact_support`.
- `retry_after_seconds` carries a relative delay; `retry_at` carries a known absolute reset time. When either is present the response also emits the standard `Retry-After` header.
- `param` names the offending parameter when applicable. On a request-decode failure it carries the full JSON path of the bad value (`widgets[3].display.chart_presentation.fill_nulls`), which is what identifies the offending widget. The `message` also names the enclosing widget's `id` when the failure reports the value it came from; a struct or array decode failure does not, so most of these read as the path alone.
- Stack traces, driver messages, raw provider responses, and diagnostic causes never appear on the wire. `_tag` is an intentionally public semantic tag, not a leaked runtime class name.
- Expected failures remain distinct tagged errors through the service and route. Unexpected defects are logged with the group and operation, then returned as a sanitized `api_error` / `internal_error`; dependency messages are never copied to public 5xx responses.

Implementation: `packages/domain/src/http/error-policy.ts`, `packages/domain/src/http/v2/public-error.ts`, and `packages/domain/src/http/v2/errors.ts`. Request-decode failures are rewritten into the envelope with a structured `param` by `V2SchemaErrors`, while response-encoding schema failures are logged and sanitized as 500 because they are server contract bugs, not bad requests. `V2UnexpectedErrors` provides the defect boundary (`apps/api/src/routes/v2/error-envelope.ts`). Both transport middleware are attached once by `MapleApiV2`, so a new group cannot accidentally omit either boundary.

Each expected domain error class is created with `HttpTaggedError` and owns its tag, status, stable code, safe copy policy, retry behavior, and recovery action. The error instance exposes its own safe `error` body from that policy, and `publicError(ErrorClass)` derives the endpoint's exact wire schema from the same definition. Static code, title, safe message, retryability, and recovery values are literals in OpenAPI as well as at runtime. Handlers fail with the original tagged error; there is no generic route-level serializer, remapper, or second per-domain presentation table at the HTTP boundary. A route may still deliberately translate a parsing failure or a response-size limit into the endpoint-specific error that describes it. `exposure: "redacted"` requires separate Maple-authored copy at compile time, while the original internal failure remains available for logs and tracing. Boundary-only failures use `defineV2Error` and are emitted through that definition's `make` constructor.

### Authentication and scopes

```
Authorization: Bearer maple_ak_…
```

v2 accepts API keys (`maple_ak_…`) and dashboard session tokens (Clerk or self-hosted JWT). API keys can be **restricted with scopes** at creation:

- Grammar: `<family>:read`, `<family>:write`, or `*`. The family is the first path segment under `/v2` (`api_keys`, `dashboards`, `alerts`, `error_issues`, `traces`, …).
- Enforcement is mechanical: `GET`/`HEAD` and explicitly declared read-only query POSTs (such as session-replay search, trace lookup, and alert preview) require `<family>:read`; mutations require `<family>:write`. `write` implies `read`.
- Two GETs return a stored secret and require `<family>:write` instead (`WRITE_SCOPED_GET_PATHS` in `auth.ts`): `GET /v2/integrations/planetscale/webhook_config` and `GET /v2/integrations/aws/connections/{id}/setup`. Both record the read in the audit log when it returns a secret.
- Keys with no scopes (all pre-v2 keys) have full access. `POST` and `GET /v2/agent_feedback` are scope-exempt: any key of the org can send and list feedback (`isScopeExemptRoute` in `auth.ts`). Session tokens are never scope-checked. The dashboard's authorization comes from org roles, like Stripe's own dashboard.
- Failing the check returns `permission_error` / `insufficient_scope`.
- Scopes bound a key; role permissions bound its holder. Each operation in the OpenAPI document states the permissions its caller's role needs (`x-required-permissions`, and `x-conditional-permissions` for what the handler asks for some requests), with a sentence in its description. They are written by `openapi-access.ts` from the access catalog (`docs/custom-roles.md`), not by hand: change the endpoint's `EndpointAccess` mark, then run `bun run ios:openapi`.
- Some writes reach data beyond their family, so they also need the read scopes for that data. Starting or restarting an investigation needs `<family>:read` for every family in `INVESTIGATION_READ_FAMILIES`, because the agent reads them. Saving new raw SQL on a dashboard, and running a stored raw-SQL widget through `widget_data`, need `traces:read`, `logs:read` and `metrics:read` (`TELEMETRY_READ_FAMILIES`, the same bar as minting a share link).

Implementation: `packages/domain/src/http/v2/auth.ts` + `packages/backend-core/src/services/auth/ApiAuthorizationV2Live.ts`; scopes are stored on `api_keys.scopes` (jsonb).

#### Device-bound credentials (DPoP)

The mobile widgets authenticate without any stored bearer secret, using DPoP (RFC 9449). A signed-in session registers the public half of a Secure Enclave P-256 key with `PUT /v2/device_credentials/{installation_id}` (optionally with an App Attest attestation over a challenge from `GET .../attestation_challenge`). The widget then signs a `DPoP` proof and trades it at `POST /v2/device_tokens` (no bearer) for a one-hour ES256 access token whose `cnf.jkt` is the key's thumbprint, and sends `Authorization: DPoP <token>` plus a fresh proof (with `ath`) on every request. Proof `jti`s are single-use (`device_proof_replays`), and every request re-reads the credential row, so a revocation (sign-out, leaving the org, demotion) applies on the next request. Device credentials carry pinned roles and server-chosen scopes: `widget_summary:read` (the widgets' reads under `/v2/widget_summary`) and, for a member who holds `incidents:respond`, `widget_summary:write` (acknowledging one of their own pages from the Pages widget); `maple_ak_` device keys keep working unchanged. Implementation: `packages/backend-core/src/services/auth/DeviceCredentialsService.ts`.

### Versioning

- The `/v2` path prefix is the major version. Breaking changes require `/v3`.
- Within v2, resource shapes evolve additively. Error `_tag` values are the compatibility identity; `code`, title, message, recovery hints, and the broad HTTP category are presentation and may be corrected without minting a new API version.
- A `Maple-Version: YYYY-MM-DD` header is reserved for future in-v2 evolution; until multiple versions exist, it is accepted and ignored.

### Idempotency (Phase 4, reserved)

Mutating endpoints will accept an `Idempotency-Key` header. Replays within the retention window return the original response. Backed by a Postgres `idempotency_keys` table keyed by `(org_id, key)`.

### Rate limiting

API-key-authenticated requests share one budget per key across the entire `/v2` surface: **600 requests per 60 seconds**. The budget is partitioned by deployment stage, and rolling a key starts a fresh budget because the replacement has a new internal key ID. Valid-key requests count even when a later scope or role check rejects them; invalid credentials and dashboard session tokens do not use this budget.

Exceeding the budget returns `429` with the standard error envelope (`type: "rate_limit_error"`, `code: "rate_limited"`) and `Retry-After: 60`. No remaining/reset headers are emitted because the backing Cloudflare binding returns only an allow/deny result.

The limiter (`packages/backend-core/src/services/auth/ApiV2RateLimiter.ts`) fails open: if its binding is missing or errors, Maple logs and traces `maple.rate_limit.outcome=failed_open` and continues the request. Cloudflare counters are local to the location serving the Worker and eventually consistent, so this is abuse protection rather than exact global quota accounting.

### Expansion: not supported

Stripe-style `expand[]` is deliberately omitted: responses embed the small, always-wanted sub-objects directly. May be revisited once real client demand exists.

## Resource catalog (target surface)

Implemented in phases; the pilot (`api_keys`) ships first and proves every convention.

| Resource                             | Endpoints                                                                                                                                                                                                                                                                                         | Backing service                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `api_keys` ✅ pilot                  | list/create/retrieve/roll/revoke, `scopes` param                                                                                                                                                                                                                                                  | `ApiKeysService`                                                                |
| `ingest_keys` ✅                     | retrieve, `GET …/public`, `POST …/public/roll`, `POST …/private/roll`                                                                                                                                                                                                                             | `OrgIngestKeysService`                                                          |
| `dashboards` ✅                      | CRUD + `versions` (list/retrieve/restore) + `templates` (list/preview/instantiate) + Perses import                                                                                                                                                                                                | `dashboards`                                                                    |
| `alerts/rules` ✅                    | CRUD + `test` + `preview` + `checks`                                                                                                                                                                                                                                                              | `AlertsService`                                                                 |
| `alerts/destinations` ✅             | CRUD + `test`                                                                                                                                                                                                                                                                                     | `AlertsService`                                                                 |
| `alerts/incidents` ✅                | list/retrieve                                                                                                                                                                                                                                                                                     | `AlertsService`                                                                 |
| `alerts/deliveries` ✅               | list delivery attempts                                                                                                                                                                                                                                                                            | `AlertsService`                                                                 |
| `error_issues` 🟡                    | list/retrieve/`service_counts` ✅; `events`, `comments`, `transitions`, `assignee`, `severity` deferred                                                                                                                                                                                           | `errors`                                                                        |
| `investigations` ✅                  | list/retrieve/create/status                                                                                                                                                                                                                                                                       | `InvestigationService`                                                          |
| `anomalies` ✅                       | incidents list/retrieve/timeseries/resolve/link-issue, `service_counts` aggregate + `PATCH` settings                                                                                                                                                                                              | `anomalies`                                                                     |
| `instrumentation/recommendations` ✅ | list + dismiss/reopen                                                                                                                                                                                                                                                                             | `RecommendationIssueService`                                                    |
| `instrumentation/audit` ✅           | retrieve (singleton report, recomputed per request)                                                                                                                                                                                                                                               | `SetupAuditService`                                                             |
| `onboarding/checklist` ✅            | retrieve + claim (singleton; steps verified per request, claim admin-only and idempotent)                                                                                                                                                                                                         | `OnboardingChecklistService`                                                    |
| `onboarding/agent_run` ✅            | start (signed-in person only; mints the single-use CLI handoff code) + retrieve (404 before a run) + latest (`run: null` before a run) + status report (409 once closed)                                                                                                                          | `OnboardingAgentRunService`, `CliDeviceAuthService`                             |
| `migrations` ✅                      | list + current (`migration: null` before the first) + start (signed-in person only; mints a single-use agent code) + retrieve + update + items and days sublists + files and days (the migration's agent sends history) + `alerts/enable`; behind the `migrations` flag                           | `MigrationService`, `MigrationFilesService`, `CliDeviceAuthService`             |
| `scrape_targets` ✅                  | CRUD + `probe` + `checks`                                                                                                                                                                                                                                                                         | `ScrapeTargetsService`                                                          |
| `status_pages` ✅                    | CRUD + `publish` + `preview` + break-glass `rotate_break_glass`/`DELETE …/break_glass` + `components` (CRUD + `reorder`) + `config` (`GET`, atomic replace `PUT`) + `custom_domain` (`GET`/`PUT`/`DELETE` + `POST …/check`) + `password` (`PUT`/`DELETE`) + `view`                                | `StatusPagesService`, `StatusPageCustomDomainsService`                          |
| `status_page_incidents` ✅           | CRUD (filter by `page_id`, `state`) + `POST …/updates`                                                                                                                                                                                                                                            | `StatusPagesService`                                                            |
| `attribute_mappings` ✅              | CRUD                                                                                                                                                                                                                                                                                              | `IngestAttributeMappingService`                                                 |
| `ingest_rules` ✅                    | CRUD + `reorder` + `stats`; writes admin-only. The gateway applies rules when `INGEST_RULES_ENABLED` is on (`docs/ingest-rules.md`)                                                                                                                                                               | `IngestRuleService`                                                             |
| `integrations/chat_*` ✅             | connector list (manifest + linked workspaces) + install/settings/unlink for org admins and engineers (install: signed-in person only); the chat platform is a value, never a path segment                                                                                                         | `ChatWorkspaceService`                                                          |
| `integrations/planetscale` ✅        | status + connect/organizations/`select_organization`/`metrics_token`/feature switches (`PATCH`)/disconnect + databases/`webhook_config`/`query_insights`/`events`                                                                                                                                 | `PlanetScaleConnectionService`, `PlanetScaleOAuthService`, `PlanetScaleService` |
| `integrations/gcp` ✅                | status (connectors + `metrics_available`) + connector create/update/delete (project, folder or organization scope) and `setup_scripts`, for org admins and engineers                                                                                                                              | `GcpConnectorService`                                                           |
| `session_replays` ✅                 | `search`/retrieve + events/transcript/`for_trace` (reduced; `facets`/`trace-summaries` deferred)                                                                                                                                                                                                  | `sessionReplays`                                                                |
| `users` ✅                           | list/retrieve + `activity` + `issues`: end users the apps identified; ids are the app's own strings, not prefixed                                                                                                                                                                                 | `UsersReadService`                                                              |
| `mobile_devices` ✅                  | list (mine) / `PUT …/{token}` register-or-refresh / `DELETE …/{token}`; per user, per org; drives push fan-out                                                                                                                                                                                    | `MobileDevicesService`                                                          |
| `agent_feedback` ✅                  | create/list; feedback about Maple from agents: `kind`, `agent` (type/name/model/version), `reason`, optional `impact`/`details`/`related_to`                                                                                                                                                      | `AgentFeedbackService`                                                          |
| `smart_alerts` ✅                    | `shadow` (status: `waiting`/`warming_up`/`scoring`/`stalled`, decision counts) + `shadow/decisions` list (filter by `decision`; each carries `notified_at`, set once it was sent), kept 30 days; `settings` GET/PUT: up to five destinations for pages and five for warnings, empty sends nothing |
| `organization` 🟡                    | retrieve (GET only shipped); update settings (incl. ClickHouse BYOC) + delete deferred                                                                                                                                                                                                            | `organizations`, `orgClickHouseSettings`                                        |
| `traces` ✅                          | search/timeseries/breakdown + direct trace/span reads                                                                                                                                                                                                                                             | `queryEngine`, `observability`                                                  |
| `logs` ✅                            | search/timeseries/breakdown + direct log reads                                                                                                                                                                                                                                                    | `queryEngine`                                                                   |
| `metrics` ✅                         | catalog + timeseries/breakdown                                                                                                                                                                                                                                                                    | `queryEngine`                                                                   |
| `services` ✅                        | `GET /v2/services`, `GET /v2/services/{name}`, `GET /v2/services/{name}/overview` (summary + all-signal series + operations, one round-trip)                                                                                                                                                      | `queryEngine`                                                                   |
| `service_map` ✅                     | `GET /v2/service_map`                                                                                                                                                                                                                                                                             | `queryEngine`                                                                   |

Also mounted, outside this table: `audit_log` (list), `environments`, `mcp_connections` (list, revoke; members see and revoke their own, admins everyone's), `instrumentation/signals` (retrieve), `widget_credentials` (mint/revoke), `widget_summary` (retrieve; `pages` list and acknowledge), and `share` (share-link reads). The contracts are in `packages/domain/src/http/v2/`.

The long tail of ~40 query-engine endpoints (facets, infra hosts/pods/nodes/workloads, Cloudflare infra, the PlanetScale infra timeseries) lives in the internal tier at `/internal/query-engine`, session-only and undocumented, and is promoted into `/v2` individually as shapes stabilize.

### Status page config document

`GET /v2/status_pages/{id}/config` returns a page's settings, theme and ordered components as one `StatusPageConfig` document (no incidents, break-glass token or publish state). Its settings include the optional footer links `privacy_url` and `terms_url` (https only, `null` for none), which `POST`/`PATCH /v2/status_pages` also accept. `PUT` the same document back to replace the page in one transaction with one revision bump: a component with an `id` is updated, one without is created, one left out is deleted, and list order is display order. Omitted optional fields take their defaults, and any invalid part (an `id` from another page, a duplicate, a foreign monitor, an unreadable theme) rejects the whole document with a 400, as does a key the document does not define (so a typo never resets a field) or more than 200 components. The read carries a `version`, a hash of the normalized document; the apply ignores that key, but `PUT …/config?if_version=<v>` answers 409 `status_page_conflict` and writes nothing when the config's content no longer hashes to `v`. It is a content tag, not the page `revision`, so monitor status flips, reconciles and publishes (which bump `revision`) never refuse an apply; only an edit to the document does. The apply locks the page row before reading its components, and component writes take the same lock, so they serialize. The MCP tools `get_status_page` (with `include_config`) and `manage_status_page action=apply_config` and the editor's JSON tab use the same document, and both send the version they read.

### Status page builder: create in one step, drafts and preview

`POST /v2/status_pages` also takes `components` (a `StatusPageDraftComponent` list: a config component without `id`, at most 200, list order is display order) and writes the page and all its components in one transaction; an invalid component, a foreign monitor or a taken slug creates nothing. `publish` picks what happens next: omitted, the page is public and the minutely sweep publishes it (what existing callers and MCP get); `true` publishes it right after the commit when edge storage is bound (a failed publish is logged, the create still succeeds and the sweep retries); `false` creates a draft. Every page carries `draft`: a draft is never written to the edge (the sweep skips it and a direct publish is a no-op) until `POST /v2/status_pages/{id}/publish` clears the flag, bumps the revision and publishes it.

Every page carries `visibility` (`public`, `password`, `internal`) and `has_password`; see `docs/status-page-visibility.md`. Changing either needs `status_pages:access` (admins). `GET /v2/status_pages/{id}/view` returns the snapshot as visitors would see it now, credentials stripped, for any member: how an internal page is read.

`POST /v2/status_pages/preview` takes a `StatusPagePreviewParams` body (the config document without `version`, components without `id`) and returns the `StatusPageSnapshot` that config would publish, built from the org's real `uptime_monitor_daily` rows and monitor states, with no incidents. It writes nothing and needs only `status_pages:read` (it is a read-only POST), so any member may call it. It previews what is typed so far: a blank name shows as `Status page`, an invalid slug as `preview`, an invalid or unreadable theme as the default theme and a non-https link as none, and no slug-taken or contrast check runs. A monitor outside the caller's org is a 400 `status_page_invalid`. Components get fixed synthetic ids from their index (`00000000-0000-4000-8000-000000000001` for the first) and the page id ends in `0`, with revision 0.

### Telemetry reads

Phase 2 exposes traces, logs, metrics, services, and the service map. Telemetry search and aggregation requests require explicit ISO-8601 UTC `start_time` and `end_time`. Search windows are capped at 7 days, timeseries at 32 days and 1,500 buckets, and breakdowns at 32 days. A breakdown over 24 hours requires an additional narrowing filter. Direct trace/span retrieval uses the `(OrgId, TraceId, SpanId)` sorting-key prefix so it returns the complete retained trace without a correctness-limiting timestamp window. Direct log retrieval derives its narrow partition window from the timestamp embedded in the log ID.

Trace IDs, span IDs, metric names, and service names remain their native OpenTelemetry identifiers. Logs have no native record ID, so search results return a deterministic `log_…` ID containing a compact timestamp and a complete-record fingerprint. Malformed log IDs return `log_id_invalid`; records outside retention return `log_not_found`.

All telemetry lists use the standard cursor envelope with a default limit of 20 and maximum of 100. Trace search filters match any span by default and return the owning trace's root summary; `filters.span_scope: "root"` restricts matching to the trace's root span (no parent), the span the summary describes; in timeseries and breakdowns it keeps entry spans (the root plus Server and Consumer spans). Trace results are ordered by start time and trace ID. Log ordering includes timestamp plus the complete composite identity. Attribute filters support equality, existence, substring, and numeric comparisons with optional negation; each attribute-filter collection is capped at 20 entries.

Each signal has explicit `POST …/timeseries` and `POST …/breakdown` operations. Requests use `aggregation`, optional scalar `group_by` for timeseries, required `group_by` for breakdowns, and nested `filters`. Timeseries responses contain chronological `series[].points`; breakdown responses contain ordered `data` entries. Inactive fields and query-engine terminology are never returned. Metric `rate` and `increase` require `metric_type: "sum"`; Apdex defaults to a 500 ms threshold.

Telemetry scope families are `traces`, `logs`, `metrics`, `services`, and `service_map`. Search, timeseries, and breakdown POSTs are read-only operations for scope enforcement, so the corresponding `<family>:read` scope is sufficient. There is no generic `/v2/query`, raw SQL, facet, attribute-discovery, or raw OTel datapoint endpoint.

Not in v2: org membership and invitations (delegated to Clerk; revisit if/when a members API is needed).

### Optional ElectricSQL `txid` metadata

The dashboard can reconcile optimistic writes against ElectricSQL synced shapes using a Postgres `txid` on mutation responses (dashboards, alert rules/destinations, error issues). The field is optional because v2 is a public API: callers neither provide nor require it, and non-ElectricSQL consumers can ignore it. When the persistence path exposes a transaction ID, Maple includes it as opaque reconciliation metadata.

## Rollout phases

- **Phase 0 ✅**: conventions doc, v2 primitives (`public-id`, `envelopes`, `errors`, `auth`), scoped API keys (schema + service + enforcement), `MapleApiV2` shell mounted at `/v2` with Scalar docs at `/v2/docs`, pilot resource `api_keys` end-to-end with tests.
- **Phase 1, core resources**: dashboards, alerts, error issues, scrape targets, ingest keys, attribute mappings, investigations, anomalies, recommendations, organization, session replays. Thin handler adapters over existing services; `txid` preserved.
- **Phase 2 ✅, telemetry reads**: signal-scoped traces/logs/metrics query operations plus services/service_map over `QueryEngineService`.
- **Phase 3 ✅, internal tier + dashboard migration**: `MapleInternalApi` at `/internal` (session-only); the dashboard uses `MapleApiV2AtomClient` and `MapleInternalAtomClient`. The v1 API is retired (2026-10-08).
- **Phase 4, hardening**: `Idempotency-Key`, `Maple-Version` header enforcement. Per-key rate limiting is implemented.
- **Phase 5, events & webhooks**: `evt_` event objects, `GET /v2/events`, `/v2/webhook_endpoints` CRUD, HMAC-signed deliveries (`Maple-Signature`) via an outbox drained by the alerting worker.

## Adding a v2 resource (checklist)

1. Contract in `packages/domain/src/http/v2/<resource>.ts`: snake_case wire schemas with an `object` literal and validated `Timestamp` fields; public IDs via `PublicId(prefix, InternalId)` (register the prefix in `public-id.ts`); lists use `ListQuery` + `ListOf`; every endpoint lists its exact error schemas with `publicError(ErrorClass)` and/or explicit boundary definitions (shared exhaustive sets such as `V2WarehouseErrors` are fine); group `.prefix("/v2/<resource>")` + `.middleware(AuthorizationV2)`. Request-validation, authorization, and unexpected-error middleware contribute their own exact tags API-wide; do not attach them per group.
2. Add the group to `MapleApiV2` in `packages/domain/src/http/v2/api.ts` and export it from `v2/index.ts`.
3. Define expected failures with `HttpTaggedError` in the domain contract. Put their public status, code, safe-copy policy, retry behavior, and recovery action on the class.
4. Handlers in `apps/api/src/routes/v2/<resource>.http.ts`: thin adapters over the existing service. Map camelCase/epoch-ms service responses to the wire model and let expected tagged errors pass through unchanged. Register the layer in `ApiV2Routes` (`apps/api/src/runtime/http-graph.ts`).
5. Tests: wire-shape encode (snake_case, public ID, envelope), public error serialization/redaction, and a PGlite service test if the service changed.
6. Confirm the resource renders correctly at `/v2/docs`.
