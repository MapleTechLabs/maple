import { formatFiltersAsWhereClause } from "@maple/query-client/query-builder"
import type { TracesQueryDraftSchema } from "@maple/query-model"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../route"
import { encodeChartParam } from "../alerts/model/shared/chart-param"
import { environmentsOf } from "./derive"
import type { Search } from "./state"

/** `/alerts/new` on the error rate the page shows: its environments and the peeked endpoint. */
export const serviceAlertHref = (serviceName: string, search: Search, spanName?: string): string => {
	const environments = environmentsOf(search) ?? []
	// Spans that name no environment have no where clause a rule can hold.
	const scoped = Arr.contains(environments, "unknown") ? [] : environments
	const service = AppRoute.AlertsCreate({ search: { serviceName } })
	if (spanName === undefined && scoped.length === 0) return hrefOf(service)
	const draft: typeof TracesQueryDraftSchema.Type = {
		id: "service",
		name: "A",
		dataSource: "traces",
		aggregation: "error_rate",
		whereClause: formatFiltersAsWhereClause({
			source: "traces",
			filters: { serviceName, spanName, environments: scoped },
		}),
		groupBy: [],
	}
	const environment = scoped.length === 0 ? "" : ` in ${Arr.join(scoped, ", ")}`
	const chart = encodeChartParam("service", {
		id: "service",
		visualization: "chart",
		dataSource: { kind: "query", resultShape: "timeseries", queries: [draft] },
		display: { title: `Error rate of ${spanName ?? serviceName}${environment}` },
	})
	return hrefOf(chart === undefined ? service : AppRoute.AlertsCreate({ search: { chart } }))
}
