import type { DashboardDocument } from "@maple/domain/http"
import { dataSourceRawSql, isQueryDataSource } from "@maple/widgets/dashboard"
import { encodeChartParam } from "../../../alerts/model/shared/chart-param"
import type { AlertsCreateSearch } from "../../../../route/search"
import { Option } from "effect"

type Widget = DashboardDocument["widgets"][number]

/** Query and raw-SQL tiles can seed an alert. */
export const isAlertable = (widget: Widget): boolean =>
	isQueryDataSource(widget.dataSource) || dataSourceRawSql(widget.dataSource) !== null

/** "Create alert": the live widget snapshot rides in `chart`. */
export const createAlertSearch = (dashboardId: string, widget: Widget): typeof AlertsCreateSearch.Type => {
	const chart = encodeChartParam(dashboardId, {
		id: widget.id,
		visualization: widget.visualization,
		dataSource: widget.dataSource,
		display: { title: widget.display.title },
	})
	return {
		dashboardId,
		widgetId: widget.id,
		...Option.match(Option.fromUndefinedOr(chart), {
			onNone: () => undefined,
			onSome: (chart) => ({ chart }),
		}),
	}
}
