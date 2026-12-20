/**
 * Cross-Worker `Cloudflare.RateLimit` declarations for customer data sources whose `namespaceId`s
 * must match everywhere (`apps/api` and `apps/ai`).
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect } from "effect"
import { DATA_SOURCE_CALL_LIMITS, DATA_SOURCE_SQL_QUERY_LIMIT } from "./DataSourceCallBudgetLive"

/**
 * Shared data-source rate limiters (Clerk production/development + customer ClickHouse SQL).
 * Declared in one place so every Worker querying customer data sources shares identical `namespaceId`s.
 */
export const bindDataSourceRateLimits = Effect.gen(function* () {
	return {
		dataSourceProductionCallLimit: yield* Cloudflare.RateLimit("DATA_SOURCE_PRODUCTION_CALL_LIMITER", {
			namespaceId: 2026110801,
			simple: DATA_SOURCE_CALL_LIMITS.production,
		}),
		dataSourceDevelopmentCallLimit: yield* Cloudflare.RateLimit("DATA_SOURCE_DEVELOPMENT_CALL_LIMITER", {
			namespaceId: 2026110802,
			simple: DATA_SOURCE_CALL_LIMITS.development,
		}),
		dataSourceSqlQueryLimit: yield* Cloudflare.RateLimit("DATA_SOURCE_SQL_QUERY_LIMITER", {
			namespaceId: 2026111801,
			simple: DATA_SOURCE_SQL_QUERY_LIMIT,
		}),
	}
})
