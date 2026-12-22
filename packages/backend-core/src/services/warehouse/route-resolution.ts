import { Effect, Option, Redacted, String as Str } from "effect"
import { WarehouseConfigError } from "@maple/domain/http"
import type {
	ExecutionTenant,
	RoutePurpose,
	RouteScope,
	WarehouseRawRouteError,
	WarehouseRoute,
	WarehouseRouteResolver,
	WarehouseTrustedRouteError,
} from "@maple/query-engine/execution"
import { orgScopedReadsApply } from "@maple/backend-platform/WarehouseConfig"
import { resolveClickHouseAccessHeaders } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import type { RetentionServiceApi } from "@maple/backend-core/retention/RetentionService"
import { effectiveDataScope, effectiveRetentionHorizon } from "./data-scope"
import { makeLimitedRoute } from "./limited-route"
import { resolveManagedConfig } from "./managed-config"
import { resolveOverride, scopedReadToken, type RouteCredentials } from "./route-credentials"

interface RouteDependencies extends RouteCredentials {
	readonly retention: Pick<RetentionServiceApi, "readHorizon">
}

/**
 * The single routing decision: purpose → backend + credentials.
 *
 *   ingest → a tenant's read on managed Tinybird?
 *              managed Tinybird, org-scoped JWT             (source: org-jwt)
 *            else managed Tinybird Events API               (source: managed)
 *   read   → org BYO row? that org's ClickHouse             (source: org-byo)
 *            a tenant's read on managed tinybird/gateway?
 *              org-scoped JWT                               (source: org-jwt)
 *            else env: tinybird-gateway|clickhouse|tinybird (source: managed)
 *   raw    → org BYO row? that org's ClickHouse             (source: org-byo)
 *            managed tinybird/gateway? org-scoped JWT       (source: org-jwt)
 *            managed vanilla CH? self-hosted mode only      (source: managed)
 *
 * Ingest notes (why writes NEVER follow the read routing):
 * - BILLING: this path bypasses the ingest gateway, where Autumn usage
 *   metering happens. Today's only `ingest` callers — demo seed, service-map
 *   rollups, alert checks — are derived/internal/demo data and deliberately
 *   unmetered. Net-new *customer* telemetry must go through the ingest
 *   gateway (as the Cloudflare edge-metrics poller does) so it is metered.
 * - When CLICKHOUSE_URL is set, the managed READ backend is a read-only
 *   query gateway that rejects inserts ("Only SELECT or DESCRIBE queries
 *   are supported. Got: InsertQuery"), and a per-org BYO override is a read
 *   concern. Tinybird is the only writable warehouse (TINYBIRD_HOST/TOKEN
 *   are required env). Routing writes anywhere else broke demo-seed
 *   onboarding.
 *
 * Raw-SQL isolation invariants (defense-in-depth, preserved verbatim):
 * BYO creds are already tenant-isolated; shared Tinybird gets a
 * datasource-scoped org JWT (works through both the SDK and the CH
 * gateway); a shared vanilla ClickHouse credential has no DB-enforced OrgId
 * scope, so raw SQL there is allowed only in single-org self-hosted mode.
 *
 * Maple's own compiled tenant reads run behind the same JWT, on the read route and on
 * tenant reads of the ingest route alike: a query compiled for another org than its
 * tenant then returns nothing instead of that org's rows. Multi-org deployments must
 * configure the signing key (checked at boot). The executor says which reads are one
 * tenant's (`scope`); writes and cross-org reads never are and keep the shared token.
 *
 * The org's retention read horizon rides on that JWT too, so it holds for compiled reads
 * and raw SQL alike. BYO ClickHouse orgs and env-level vanilla ClickHouse do not use the
 * token and are not bounded: those orgs own their cluster.
 */
export const makeResolveRoute = (deps: RouteDependencies): WarehouseRouteResolver => {
	const { env, orgTokens, retention } = deps
	const limitedRoute = makeLimitedRoute(deps)
	const resolveRouteEffect = Effect.fn("WarehouseQueryService.resolveRoute")(function* (
		tenant: ExecutionTenant,
		purpose: RoutePurpose,
		label: string,
		scope?: RouteScope,
	) {
		yield* Effect.annotateCurrentSpan("orgId", tenant.orgId)
		yield* Effect.annotateCurrentSpan("warehouse.route", purpose)
		// A caller limited to namespaces takes none of the routes below: its filtered token, or
		// nothing. Writes and capability probes read no rows.
		// The request's scope narrowed by the tenant's own; the result caches key on the same helper.
		const dataScope = yield* effectiveDataScope(tenant)
		if (dataScope._tag === "Namespaces" && (scope !== undefined || purpose === "raw")) {
			return yield* limitedRoute(tenant, purpose, label, scope, dataScope.namespaces)
		}
		// A read the executor verified is one tenant's always runs on the org-scoped token where
		// managed reads are Tinybird, so Tinybird keeps it to its org even if Maple compiled it for
		// another. Writes and cross-org reads carry no scope and keep the shared token; vanilla
		// ClickHouse has no such token.
		const orgScopedRead = scope?.kind === "tenant" && orgScopedReadsApply(env) ? scope : undefined

		if (purpose === "ingest" && orgScopedRead !== undefined) {
			const jwt = yield* scopedReadToken(deps, tenant, label, orgScopedRead.sql)
			yield* Effect.annotateCurrentSpan("clientSource", "managed")
			yield* Effect.annotateCurrentSpan("query.routing", "ingest")
			yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
			yield* Effect.annotateCurrentSpan("maple.tinybird.token.scope", "org_jwt")
			return {
				source: "org-jwt" as const,
				config: { kind: "tinybird" as const, host: env.TINYBIRD_HOST, token: jwt },
				clientCacheKey: `ingest-read:${tenant.orgId}`,
			}
		}

		if (purpose === "ingest") {
			// Legacy attrs, dual-emitted until dashboards move to `warehouse.*`.
			yield* Effect.annotateCurrentSpan("clientSource", "managed")
			yield* Effect.annotateCurrentSpan("query.routing", "ingest")
			yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
			return {
				source: "managed" as const,
				config: {
					kind: "tinybird" as const,
					host: env.TINYBIRD_HOST,
					token: Redacted.value(env.TINYBIRD_TOKEN),
				},
				clientCacheKey: "write:managed",
			}
		}

		// A per-org BYO ClickHouse row (`org_clickhouse_settings`) overrides the
		// managed upstream for that org's reads AND raw SQL (the credentials are
		// already tenant-isolated).
		const override = yield* resolveOverride(deps, tenant, label)
		if (Option.isSome(override)) {
			yield* Effect.annotateCurrentSpan("clientSource", "org_override")
			yield* Effect.annotateCurrentSpan("db.client", "clickhouse")
			const accessHeaders = resolveClickHouseAccessHeaders(override.value, override.value.url)
			return {
				source: "org-byo" as const,
				config: {
					kind: "clickhouse" as const,
					url: override.value.url,
					username: override.value.user,
					password: override.value.password,
					database: override.value.database,
					...Option.match(Option.fromUndefinedOr(accessHeaders), {
						onNone: () => undefined,
						onSome: (accessHeaders) => ({ headers: accessHeaders }),
					}),
				},
				clientCacheKey: purpose === "raw" ? `raw:${tenant.orgId}` : `read:${tenant.orgId}`,
			}
		}

		yield* Effect.annotateCurrentSpan("clientSource", "managed")
		const managed = yield* resolveManagedConfig(env)
		if (purpose === "read" && orgScopedRead === undefined) {
			// The org token carries the org's retention read horizon. `warmRoute` lands here,
			// so the reads a request then fans out find it cached instead of each asking Postgres.
			if (orgScopedReadsApply(env)) {
				yield* effectiveRetentionHorizon(tenant.orgId, retention.readHorizon)
			}
			return { source: "managed" as const, ...managed }
		}

		// Raw SQL on the shared warehouse needs tenant isolation. Shared Tinybird
		// is isolated with a datasource-scoped JWT; the same token works through
		// both the SDK and Tinybird's ClickHouse-compatible gateway.
		const clientCacheKey = `${purpose === "read" ? "read" : "raw"}:${tenant.orgId}`
		if (managed.config.kind === "tinybird" || managed.config.kind === "tinybird-gateway") {
			const jwt =
				purpose === "read" && orgScopedRead !== undefined
					? yield* scopedReadToken(deps, tenant, label, orgScopedRead.sql)
					: yield* orgTokens.getOrgReadToken(tenant.orgId, "raw-sql")
			yield* Effect.annotateCurrentSpan("maple.tinybird.token.scope", "org_jwt")
			return {
				source: "org-jwt" as const,
				config:
					managed.config.kind === "tinybird"
						? { ...managed.config, token: jwt }
						: { ...managed.config, password: jwt },
				clientCacheKey,
			}
		}

		// A shared vanilla ClickHouse credential has no database-enforced OrgId
		// scope. It is safe only in Maple's single-org self-hosted deployment mode.
		if (Str.toLowerCase(env.MAPLE_AUTH_MODE) !== "self_hosted") {
			return yield* new WarehouseConfigError({
				pipeName: label,
				message:
					"Raw SQL on managed vanilla ClickHouse is available only in single-org self-hosted mode",
			})
		}
		return { source: "managed" as const, config: managed.config, clientCacheKey }
	})

	function resolveRoute(
		tenant: ExecutionTenant,
		purpose: "read",
		label: string,
	): Effect.Effect<WarehouseRoute, WarehouseTrustedRouteError>
	function resolveRoute(
		tenant: ExecutionTenant,
		purpose: "ingest",
		label: string,
	): Effect.Effect<WarehouseRoute>
	function resolveRoute(
		tenant: ExecutionTenant,
		purpose: "read" | "ingest",
		label: string,
	): Effect.Effect<WarehouseRoute, WarehouseTrustedRouteError>
	function resolveRoute(
		tenant: ExecutionTenant,
		purpose: "raw",
		label: string,
	): Effect.Effect<WarehouseRoute, WarehouseRawRouteError>
	function resolveRoute(
		tenant: ExecutionTenant,
		purpose: RoutePurpose,
		label: string,
		scope?: RouteScope,
	): Effect.Effect<WarehouseRoute, WarehouseRawRouteError>
	function resolveRoute(
		tenant: ExecutionTenant,
		purpose: RoutePurpose,
		label: string,
		scope?: RouteScope,
	): Effect.Effect<WarehouseRoute, WarehouseRawRouteError> {
		return resolveRouteEffect(tenant, purpose, label, scope)
	}

	return resolveRoute
}
