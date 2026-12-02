// The Foldkit query panel's HTML per state, the baselines its Effect UI port is held to
// (`__parity__/<state>.html`). Deleted with the Foldkit panel; the baselines stay.
import { foldkitHtml } from "@maple/views/parity/render"
import { Submodel } from "foldkit"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { nextRowId, parseConditionRows } from "../../../page/kit/query-builder/condition-rows"
import * as QueryPanel from "../../../page/kit/query-builder/panel"
import { queryPanelView } from "../../../page/kit/query-builder/view"
import { PANEL_STATES, type PanelState } from "./states"

const modelOf = (state: PanelState): QueryPanel.Model => {
	const base = QueryPanel.init("panel")
	const { query } = state
	const rows = Option.getOrElse(parseConditionRows(query.whereClause, query.dataSource), () => [])
	return {
		...base,
		collapsed: state.isCollapsed === true ? [query.id] : [],
		whereModes: state.isTextMode === true ? { [query.id]: "text" } : {},
		conditions:
			state.hasNewRow === true
				? { [query.id]: [...rows, { id: nextRowId(rows), key: "", operator: "=", values: [] }] }
				: {},
	}
}

const view = Submodel.defineView<QueryPanel.Model, QueryPanel.Message, Readonly<{ state: PanelState }>>(
	(model, { state }, h) =>
		queryPanelView(
			model,
			{
				query: state.query,
				index: state.index ?? 0,
				canRemove: state.canRemove ?? true,
				intervalPlaceholder: state.intervalPlaceholder ?? "Auto",
				hasHeaderActions: state.hasHeaderActions ?? false,
				hasVisibilityToggle: state.hasVisibilityToggle ?? false,
				metricOptions: state.metricOptions ?? [],
				metricSearch: state.metricSearch ?? "",
				metricBreakdownKeys: state.breakdownKeys,
				autocompleteValues: state.values ?? {},
			},
			h,
		),
)

describe("query panel baselines (Foldkit)", () => {
	it.each(PANEL_STATES)("draws %s", async (name, state) => {
		const html = await foldkitHtml<QueryPanel.Message>((h) => view(modelOf(state), { state }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
