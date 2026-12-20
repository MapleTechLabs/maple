/**
 * What the collector may read in Tinybird, as the scopes of the read JWT the deploy signs. Keep
 * {@link INTERNAL_READ_DATASOURCES} in step with the collector's queries: a datasource missing
 * here is refused outright by Tinybird.
 */
import { escapeClickHouseString } from "@maple-dev/effect-orm/sql"
import type { TinybirdReadJwtPayload, TinybirdReadScope } from "@maple/infra/secret-slot-keys"
import { Array as Arr, Number as Num, Record as Rec } from "effect"

/** The Worker env key the signed JWT is bound under. */
export const TINYBIRD_READ_JWT_ENV = "TINYBIRD_INTERNAL_READ_JWT"

export const INTERNAL_READ_JWT_NAME = "maple-internal-dashboard"

/** 90 days: re-signed on every prd deploy, so it lapses 90 days after the last one. */
export const INTERNAL_READ_JWT_TTL_SECONDS = 7_776_000

/**
 * `all`: every org's rows, for counting orgs; only datasources that hold counts and no customer
 * content. `internal`: only Maple's own org, for its own product events and spans.
 */
export type ReadReach = "all" | "internal"

export const INTERNAL_READ_DATASOURCES = {
	// Rows per org, feature and day for the warehouse features, and nothing else.
	org_feature_usage_daily: "all",
	// Hourly usage counts per org and service.
	service_usage: "all",
	alert_checks: "all",
	// Maple's own app navigations (pages) and its API, MCP and chat spans: never a customer's rows.
	product_events: "internal",
	traces: "internal",
} as const satisfies Record<string, ReadReach>

export type InternalReadDatasource = keyof typeof INTERNAL_READ_DATASOURCES

/** The row filter for one reach. `OrgId != ''` is the narrowest always-true filter a scope accepts. */
export const filterFor = (reach: ReadReach, internalOrgId: string): string =>
	reach === "internal" ? `OrgId = '${escapeClickHouseString(internalOrgId)}'` : "OrgId != ''"

export const internalReadScopes = (internalOrgId: string): ReadonlyArray<TinybirdReadScope> =>
	Arr.map(Rec.toEntries(INTERNAL_READ_DATASOURCES), ([resource, reach]): TinybirdReadScope => ({
		type: "DATASOURCES:READ",
		resource,
		filter: filterFor(reach, internalOrgId),
	}))

export const internalReadJwtPayload = (input: {
	readonly workspaceId: string
	readonly internalOrgId: string
	readonly nowSeconds: number
}): TinybirdReadJwtPayload => ({
	workspace_id: input.workspaceId,
	name: INTERNAL_READ_JWT_NAME,
	exp: Num.sum(input.nowSeconds, INTERNAL_READ_JWT_TTL_SECONDS),
	scopes: internalReadScopes(input.internalOrgId),
})
