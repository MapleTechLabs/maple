import type { DashboardDocument } from "@maple/domain/http"
import { dataSourceRawSql, isQueryDataSource } from "@maple/widgets/dashboard"
import {
	interpolateDisplayText,
	interpolateWidgetParams,
	type VariableValues,
} from "@maple/query-client/dashboard-variables"
import { encodeChartParam } from "../../../alerts/model/shared/chart-param"
import type { AlertsCreateSearch } from "../../../../route/search"
import { Option } from "effect"

type Widget = DashboardDocument["widgets"][number]

/** Query and raw-SQL tiles can seed an alert. */
export const isAlertable = (widget: Widget): boolean =>
	isQueryDataSource(widget.dataSource) || dataSourceRawSql(widget.dataSource) !== null

/** "Create alert": the live widget snapshot rides in `chart`, reading and named with the variable values it draws with. */
export const createAlertSearch = (
	dashboardId: string,
	widget: Widget,
	variables: VariableValues,
): typeof AlertsCreateSearch.Type => {
	const chart = encodeChartParam(dashboardId, {
		id: widget.id,
		visualization: widget.visualization,
		dataSource: interpolateWidgetParams({ ...widget.dataSource }, variables),
		display: {
			title: Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(widget.display.title), (title) =>
					interpolateDisplayText(title, variables),
				),
			),
		},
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
