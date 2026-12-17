import { Option } from "effect"
import type { QueryBuilderQueryDraftPayload } from "@maple/query-model"
import { combineWhere, makeQueryDraft, serviceWhereClause } from "./dashboard-templates/helpers"
import type { RuntimePanelSeries } from "./runtime-metrics"

/**
 * The query the service page runs for one runtime series: the whole service as one line. Without
 * a service the caller scopes the built query itself, which a name the where-clause grammar
 * cannot quote (one holding both quote kinds) needs.
 */
export const runtimeSeriesDraft = (
	series: RuntimePanelSeries,
	serviceName?: string,
): QueryBuilderQueryDraftPayload =>
	makeQueryDraft({
		id: `runtime-${series.id}`,
		name: "A",
		dataSource: "metrics",
		metricName: series.metricName,
		metricType: series.metricType,
		// Only a counter is read as a rate.
		isMonotonic: series.aggregation === "rate",
		aggregation: series.aggregation,
		whereClause: combineWhere(serviceWhereClause(serviceName), series.where),
		...Option.match(Option.fromUndefinedOr(series.spaceAggregation), {
			onNone: () => undefined,
			onSome: (spaceAggregation) => ({ spaceAggregation }),
		}),
	})
