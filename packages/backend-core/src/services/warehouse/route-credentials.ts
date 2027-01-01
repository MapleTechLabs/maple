import { Effect } from "effect"
import { WarehouseConfigError, WarehouseUpstreamError } from "@maple/domain/http"
import type { ExecutionTenant } from "@maple/query-engine/execution"
import type { WarehouseConfigApi } from "@maple/backend-platform/WarehouseConfig"
import type { OrgClickHouseRuntimeConfigApi } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import type { TinybirdOrgTokenServiceApi } from "@maple/backend-core/warehouse/TinybirdOrgTokenService"
import { effectiveClickHouse } from "./data-scope"
import type { ManagedWarehouseEnv } from "./managed-config"

export interface RouteCredentials {
	readonly env: ManagedWarehouseEnv & Pick<WarehouseConfigApi, "TINYBIRD_SIGNING_KEY" | "MAPLE_AUTH_MODE">
	readonly orgClickHouseSettings: Pick<OrgClickHouseRuntimeConfigApi, "resolveRuntimeConfig">
	readonly orgTokens: TinybirdOrgTokenServiceApi
}

// A failed settings read is transient and not actionable on a data page,
// so queries report it as the retryable warehouse outage.
export const resolveOverride = (
	{ orgClickHouseSettings }: Pick<RouteCredentials, "orgClickHouseSettings">,
	tenant: ExecutionTenant,
	label: string,
) =>
	orgClickHouseSettings.resolveRuntimeConfig(tenant.orgId).pipe(
		Effect.catchTag("@maple/http/errors/OrgClickHouseSettingsPersistenceError", (error) =>
			Effect.fail(
				new WarehouseUpstreamError({
					message: `Could not load the org's data connection settings: ${error.message}`,
					pipeName: label,
					cause: error,
				}),
			),
		),
		Effect.flatMap((current) => effectiveClickHouse(tenant.orgId, current)),
	)

// Compiled reads and namespace-limited reads fail closed if the token cannot be minted.
// Unrestricted raw SQL preserves the token service's own typed errors instead.
export const scopedReadToken = (
	{ orgTokens }: RouteCredentials,
	tenant: ExecutionTenant,
	label: string,
	statement: string | undefined,
	rowFilters?: ReadonlyMap<string, string>,
) =>
	orgTokens
		.getOrgReadToken(
			tenant.orgId,
			statement === undefined ? "raw-sql" : "trusted-read",
			statement,
			rowFilters,
		)
		.pipe(
			Effect.mapError(
				(error) =>
					new WarehouseConfigError({
						pipeName: label,
						message: `Org-scoped read token is unavailable: ${error.message}`,
					}),
			),
		)
