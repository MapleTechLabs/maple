import { Effect } from "effect"
import type { OrgClickHouseSettingsServiceApi } from "../services/org/OrgClickHouseSettingsService"

const die = () => Effect.die("This settings method is not available in this test harness")

/** OrgClickHouseSettingsService for harnesses that only reach a few of its methods; the rest die. */
export const makeOrgClickHouseSettingsStub = (
	overrides: Partial<OrgClickHouseSettingsServiceApi> = {},
): OrgClickHouseSettingsServiceApi => ({
	get: die,
	upsert: die,
	delete: die,
	schemaDiff: die,
	applySchema: die,
	applySchemaStatus: die,
	resolveRuntimeConfig: die,
	primeRuntimeConfigs: die,
	invalidateRuntimeConfig: () => Effect.succeed(false),
	isWarehouseWriteReady: die,
	collectorConfig: die,
	...overrides,
})
