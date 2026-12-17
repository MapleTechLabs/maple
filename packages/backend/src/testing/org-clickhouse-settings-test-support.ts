import { Effect } from "effect"
import type { OrgClickHouseRuntimeConfigApi } from "../services/org/OrgClickHouseRuntimeConfig"

const die = () => Effect.die("This runtime-config method is not available in this test harness")

/** OrgClickHouseRuntimeConfig for harnesses that only reach a few of its methods; the rest die. */
export const makeOrgClickHouseRuntimeConfigStub = (
	overrides: Partial<OrgClickHouseRuntimeConfigApi> = {},
): OrgClickHouseRuntimeConfigApi => ({
	resolveRuntimeConfig: die,
	primeRuntimeConfigs: die,
	invalidateRuntimeConfig: () => Effect.succeed(false),
	isWarehouseWriteReady: die,
	...overrides,
})
