// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The services overview, a warehouse read shared with the Foldkit services list through `ReadCache`. */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { loadServiceOverview, OverviewInput } from "../../page/services/list/command"
import { ServiceRow } from "../../page/services/list/model"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

const ServiceRows = Schema.Array(ServiceRow)

/** The services list's `FetchOverview` key, so either page answers the other. */
export const serviceOverviewRead = cachedRead({
	operation: "getServiceOverview",
	idleTtlMs: IdleTtl.serviceOverview,
	schema: ServiceRows,
	orgId: ({ orgId }: { readonly orgId: string; readonly input: OverviewInput }) => orgId,
	input: ({ input }) => ({ data: input }),
	load: ({ input }) => warehouseRead(loadServiceOverview(input)),
})

/** One row per service and environment over the window in `input`, filters applied. */
export class ServiceOverview extends Query.Service<ServiceOverview>()("maple/ServiceOverview", {
	args: { orgId: Schema.String, input: OverviewInput },
	success: ServiceRows,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(serviceOverviewRead.fetcher)
}
