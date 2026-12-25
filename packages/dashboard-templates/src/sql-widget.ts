import type { WidgetDef } from "@maple/dashboard-templates/types"
import { rawSqlDisplayTypeFor } from "@maple/widgets"
import { makeRawSqlDataSource } from "@maple/widgets/dashboard"

/** Zero-fills empty buckets so a burst draws as a spike rather than a lone, invisible point. */
export const FILL =
	"WITH FILL FROM toStartOfInterval($__startTime, INTERVAL $__interval_s SECOND) TO $__endTime STEP INTERVAL $__interval_s SECOND"

/** A widget answered by SQL, for what the query builder cannot express. */
export function sqlWidget(opts: {
	id: string
	visualization: "chart" | "stat" | "table"
	sql: string
	display: WidgetDef["display"]
	layout: WidgetDef["layout"]
}): WidgetDef {
	return {
		id: opts.id,
		visualization: opts.visualization,
		dataSource: makeRawSqlDataSource({
			sql: opts.sql,
			displayType: rawSqlDisplayTypeFor(opts.visualization, opts.display.chartId),
			// A stat reads `data[0].value`.
			...(opts.visualization === "stat" && {
				transform: { reduceToValue: { field: "value", aggregate: "first" } },
			}),
		}),
		display: opts.display,
		layout: opts.layout,
	}
}
