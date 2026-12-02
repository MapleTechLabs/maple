// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The query panel on a state's draft, for its parity and behaviour tests and the lab. */
import { Effect, Layer, Option } from "effect"
import { nextRowId, parseConditionRows } from "../../../page/kit/query-builder/condition-rows"
import { ReadWhereKeyValues } from "../../queries/where-values"
import { ENTRY_MODEL, type QueryPanelModel, type QueryPanelProps } from "./messages"
import { QueryPanelDef, queryPanelImpl } from "./QueryPanel"
import type { PanelState } from "./states"

export const panelFixtureProps = (state: PanelState): QueryPanelProps => ({
	query: state.query,
	index: state.index ?? 0,
	canRemove: state.canRemove ?? true,
	intervalPlaceholder: state.intervalPlaceholder ?? "Auto",
	hasHeaderActions: state.hasHeaderActions ?? false,
	hasVisibilityToggle: state.hasVisibilityToggle ?? false,
	metricOptions: state.metricOptions ?? [],
	metricSearch: state.metricSearch ?? "",
	breakdownKeys: state.breakdownKeys ?? { attributes: [], resources: [] },
	values: state.values ?? {},
	window: null,
})

/** The Model a state leaves: collapsed, in Text, or with a row just added. */
export const panelSeed = (state: PanelState): QueryPanelModel => {
	const { query } = state
	const rows = Option.getOrElse(parseConditionRows(query.whereClause, query.dataSource), () => [])
	return {
		...ENTRY_MODEL,
		isCollapsed: state.isCollapsed === true,
		whereMode: state.isTextMode === true ? "text" : null,
		conditions:
			state.hasNewRow === true
				? [...rows, { id: nextRowId(rows), key: "", operator: "=", values: [] }]
				: null,
	}
}

export const seededQueryPanel = (seed: QueryPanelModel) =>
	QueryPanelDef.make({ ...queryPanelImpl, init: () => seed })

/** No key values are read: every lookup waits. */
export const panelFixtureLayer = Layer.mergeAll(ReadWhereKeyValues.toLayer(() => Effect.never))
