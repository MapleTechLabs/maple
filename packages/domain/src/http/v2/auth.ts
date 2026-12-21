import { HttpApiMiddleware, HttpApiSecurity, OpenApi } from "effect/http-api"
import { Number as Num, Context as EffectContext, Schema, Array as Arr, String as Str } from "effect"
import { ApiKeyLookupPersistenceError, type ApiKeyKind } from "../api-keys"
import {
	AuthorizationUnavailableError,
	Context,
	OrganizationWrongRegionError,
	UnauthorizedError,
} from "../current-tenant"
import {
	type CalledEndpoint,
	decideEndpointAccess,
	type EndpointAccessDecision,
	isUnmarked,
	ScopedTelemetry,
} from "../endpoint-access"
import { probeReportScopeSource } from "../../probe-label"
import { type Permission, SCOPED_READ, isProbeReportScope } from "../../policy"
import {
	V2InsufficientPermissions,
	V2InsufficientScope,
	V2InvalidCredentials,
	V2InvalidDpopProof,
	V2NoActiveOrganization,
	V2OrganizationAccessDenied,
	V2InvalidRequest,
	V2RateLimited,
	V2ResponseSchemaFailure,
	V2UnexpectedFailure,
	V2WorkerUnavailable,
} from "./errors"
import { publicError } from "./public-error"

/**
 * v2 bearer authorization. Same credential resolution as v1 (`maple_ak_…` API
 * key, else Clerk/self-hosted session token) but errors use the v2 envelope
 * and API keys are subject to scope enforcement (see docs/api-v2.md#authentication-and-scopes).
 *
 * Note: the error option must stay a *list* of schemas (not `Schema.Union`) so
 * each error keeps its own `httpApiStatus` when responses are encoded.
 */
export class AuthorizationV2 extends HttpApiMiddleware.Service<
	AuthorizationV2,
	{
		provides: Context
	}
>()("AuthorizationV2", {
	error: [
		V2InvalidCredentials.schema,
		V2InvalidDpopProof.schema,
		V2InsufficientScope.schema,
		V2InsufficientPermissions.schema,
		V2RateLimited.schema,
		V2OrganizationAccessDenied.schema,
		V2NoActiveOrganization.schema,
		publicError(OrganizationWrongRegionError),
		publicError(ApiKeyLookupPersistenceError),
		publicError(UnauthorizedError),
		publicError(AuthorizationUnavailableError),
	],
	security: {
		bearer: HttpApiSecurity.bearer.pipe(
			HttpApiSecurity.annotateMerge(
				OpenApi.annotations({
					description:
						"Authenticate every request with a Bearer token: `Authorization: Bearer <token>`. Accepts a Maple API key (`maple_ak_…`) or a dashboard session token (Clerk / self-hosted JWT). API keys may be restricted with scopes (see the `Scope` schema). A device-bound access token from `POST /v2/device_tokens` is sent as `Authorization: DPoP <token>` together with a `DPoP` proof header (RFC 9449) instead.",
					format: "maple_ak_… API key or session JWT",
				}),
			),
		),
	},
}) {}

/** Converts unexpected route defects into the public v2 API-error envelope. */
export class V2UnexpectedErrors extends HttpApiMiddleware.Service<V2UnexpectedErrors>()(
	"V2UnexpectedErrors",
	{ error: [V2UnexpectedFailure.schema, V2WorkerUnavailable.schema] },
) {}

/**
 * Rewrites request-decode failures (params/query/payload schema errors) into
 * the v2 `invalid_request_error` envelope. Implemented in apps/api via
 * `HttpApiMiddleware.layerSchemaErrorTransform`; `MapleApiV2` attaches it once
 * after composing every resource group.
 */
export class V2SchemaErrors extends HttpApiMiddleware.Service<V2SchemaErrors>()("V2SchemaErrors", {
	error: [V2InvalidRequest.schema, V2ResponseSchemaFailure.schema],
}) {}

export const V2Scope = Schema.String.check(
	Schema.isPattern(
		new RegExp(
			String.raw`^((?!probe_reports:)[a-z][a-z0-9_]*:(read|write)|${probeReportScopeSource}|\*)$`,
			"u",
		),
		{
			description: 'scope like "dashboards:read", "probe_reports~checkout~prod:write", or "*"',
		},
	),
).annotate({
	identifier: "Scope",
	title: "Scope",
	description:
		"Permission grant on a restricted API key. Grammar: `<family>:read`, `<family>:write`, or `*` (all). Probe reports require probe_reports~SERVICE~ENVIRONMENT:write. The family is the first path segment under `/v2` (e.g. `api_keys`, `dashboards`, `alerts`). `write` implies `read`; a key with no scopes has full access.",
	examples: ["api_keys:read", "dashboards:write", "*"],
})
export type V2Scope = typeof V2Scope.Type

export interface RequiredScope {
	/** First path segment under /v2, e.g. "api_keys". */
	readonly family: string
	readonly access: "read" | "write"
}

/** POST endpoints that are semantically read-only despite carrying a JSON body. */
const READ_ONLY_POST_PATHS = new Set([
	"/v2/session_replays/search",
	"/v2/session_replays/for_trace",
	"/v2/alerts/rules/preview",
	// Checks a graph without saving it.
	"/v2/alerts/flows/validate",
	"/v2/alerts/flows/backtest",
	"/v2/status_pages/preview",
	"/v2/ingest_rules/preview",
	"/v2/services/health",
	"/v2/traces/search",
	"/v2/traces/timeseries",
	"/v2/traces/breakdown",
	"/v2/logs/search",
	"/v2/logs/timeseries",
	"/v2/logs/breakdown",
	"/v2/metrics/timeseries",
	"/v2/metrics/breakdown",
	// The Prometheus query API; Grafana POSTs its reads as forms.
	"/v2/metrics/prometheus/api/v1/query",
	"/v2/metrics/prometheus/api/v1/query_range",
	"/v2/metrics/prometheus/api/v1/series",
	"/v2/metrics/prometheus/api/v1/labels",
	"/v2/metrics/prometheus/api/v1/query_exemplars",
	"/v2/metrics/prometheus/api/v1/format_query",
	// Live proxies to PlanetScale, POST because the window + filters make a long
	// key that belongs in a body — reads, not writes.
	"/v2/integrations/planetscale/query_insights",
	"/v2/integrations/planetscale/events",
])

/** Same, for read-only POST endpoints whose path carries a resource id. */
const READ_ONLY_POST_PATTERNS: ReadonlyArray<RegExp> = [
	// Builds the dashboard a template would create, without creating it.
	/^\/v2\/dashboards\/templates\/[^/]+\/preview$/,
	// Evaluates a saved dashboard's widgets; the body is the batch, not a change.
	/^\/v2\/dashboards\/[^/]+\/widget_data$/,
]

const isReadOnlyPost = (path: string): boolean =>
	READ_ONLY_POST_PATHS.has(path) || Arr.some(READ_ONLY_POST_PATTERNS, (pattern) => pattern.test(path))

/**
 * GETs whose answer carries a stored secret, by route template: a scoped key needs write for
 * them, like the POSTs that hand the same kind of secret out.
 */
const WRITE_SCOPED_GET_PATHS = new Set([
	"/v2/integrations/planetscale/webhook_config",
	"/v2/integrations/aws/connections/:id/setup",
])

/**
 * Mechanical scope derivation: the resource family is the first path segment
 * after `/v2/`. GET/HEAD and explicitly registered read-only POST queries require
 * read access, except the GETs registered in `WRITE_SCOPED_GET_PATHS`; mutation
 * methods require write access.
 *
 * `routePath` must be the router's **matched route template** (`/v2/api_keys`,
 * `/v2/api_keys/:keyId`), never the raw request URL. The router matches
 * case-insensitively, decodes percent-escapes, collapses duplicate slashes and
 * strips `;`-suffixes, so a raw URL that reaches an endpoint (`/V2/api_keys`,
 * `/v2/%61pi_keys`) can miss this pattern while the handler still runs. Null
 * means "unclassifiable" and callers must fail closed, not skip the check.
 */
export const requiredScopeForRoute = (method: string, routePath: string): RequiredScope | null => {
	const [, family] = /^\/v2\/([a-z][a-z0-9_]*)(?:\/|$)/.exec(routePath) ?? []
	if (family === undefined) return null
	const isRead =
		method === "GET" || method === "HEAD"
			? !WRITE_SCOPED_GET_PATHS.has(routePath)
			: method === "POST" && isReadOnlyPost(routePath)
	return { family, access: isRead ? "read" : "write" }
}

/**
 * Whether an unmarked `/v2` write is a read by the scope registry (a POST search). `routePath` is
 * the matched route template.
 */
export const isRegisteredRead = (called: CalledEndpoint, routePath: string): boolean =>
	isUnmarked(called) && requiredScopeForRoute(called.endpoint.method, routePath)?.access === "read"

/**
 * {@link decideEndpointAccess} for `/v2`: a registered read needs `telemetry:read` (or
 * `telemetry:read_scoped` when marked with {@link ScopedTelemetry}) rather than being refused.
 */
export const decideEndpointAccessV2 = (
	permissions: ReadonlyArray<Permission>,
	called: CalledEndpoint,
	routePath: string,
): EndpointAccessDecision => {
	if (!isRegisteredRead(called, routePath)) return decideEndpointAccess(permissions, called)
	const scopedAnswers =
		EffectContext.get(called.endpoint.annotations, ScopedTelemetry) &&
		Arr.contains(permissions, SCOPED_READ)
	return Arr.contains(permissions, "telemetry:read") || scopedAnswers
		? { _tag: "Allowed" }
		: { _tag: "Denied", permission: "telemetry:read" }
}

/**
 * Endpoints any `standard` API key of the org may call regardless of its scopes: an agent holding a
 * narrow key can still file Maple product feedback and read the org's submitted feedback.
 * Does not exempt `device` or `mcp` keys (see {@link SCOPE_EXEMPT_KINDS}).
 */
const SCOPE_EXEMPT_ROUTES = new Set(["POST /v2/agent_feedback", "GET /v2/agent_feedback"])

/**
 * Key kinds the exemption extends to. Device credentials are bounded by the server that minted
 * them, so their scopes are the whole of their authority and nothing is exempt for them.
 */
const SCOPE_EXEMPT_KINDS: ReadonlySet<ApiKeyKind> = new Set<ApiKeyKind>(["standard"])

/** Whether `method` on the matched route template skips the scope check for a key of `kind`. */
export const isScopeExemptRoute = (method: string, routePath: string, kind: ApiKeyKind): boolean => {
	if (!SCOPE_EXEMPT_KINDS.has(kind)) return false
	// A loop, not a regex: the route path is request-derived, and `/\/+$/` backtracks on long runs of `/`.
	let end = routePath.length
	while (end > 1 && routePath[Num.decrement(end)] === "/") end = Num.decrement(end)
	return SCOPE_EXEMPT_ROUTES.has(`${method} ${Str.slice(0, end)(routePath)}`)
}

/**
 * Scope check for API-key tenants. `write` implies `read` (Stripe semantics).
 * A key with no scopes recorded (legacy key) has full access; session-token
 * tenants are never scope-checked (they carry no scopes).
 */
export const scopeAllows = (
	scopes: ReadonlyArray<string> | null | undefined,
	required: RequiredScope,
): boolean => {
	if (scopes == null) return true
	if (scopes.includes("*")) return true
	// Route admission only. The handler also matches the deployment in the body.
	if (required.family === "probe_reports")
		return required.access === "write" && Arr.some(scopes, isProbeReportScope)
	if (scopes.includes(`${required.family}:write`)) return true
	return required.access === "read" && scopes.includes(`${required.family}:read`)
}

/** The telemetry a share link or a raw-SQL widget serves; a scoped key must read all of it. */
export const TELEMETRY_READ_FAMILIES = ["traces", "logs", "metrics"] as const

/** What an investigation's agent reads with its read-only toolset. */
export const INVESTIGATION_READ_FAMILIES = [
	...TELEMETRY_READ_FAMILIES,
	"services",
	"service_map",
	"error_issues",
	"session_replays",
	"alerts",
	"anomalies",
	"dashboards",
	"sources",
	"instrumentation",
	"integrations",
] as const

/** The families in `families` that `scopes` cannot read; empty when unscoped. */
export const missingReadScopes = (
	scopes: ReadonlyArray<string> | null | undefined,
	families: ReadonlyArray<string>,
): ReadonlyArray<string> => Arr.filter(families, (family) => !scopeAllows(scopes, { family, access: "read" }))
