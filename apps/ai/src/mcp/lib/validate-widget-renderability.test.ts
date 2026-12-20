import { describe, expect, it } from "vitest"
import {
	makeProductEventsFunnelDataSource,
	makePromqlDataSource,
	makeQueryDataSource,
} from "@maple/widgets/dashboard"
import { makeQueryDraft } from "@maple/backend/dashboard-templates/helpers"
import type { PanelType } from "@maple/domain/http"
import { collectDocumentRenderWarnings, validateWidgetRenderability } from "./validate-widget-renderability"
import { Array as Arr } from "effect"

const querySource = (
	overrides: Parameters<typeof makeQueryDraft>[0] extends never
		? never
		: Partial<Parameters<typeof makeQueryDraft>[0]> = {},
) =>
	makeQueryDataSource({
		resultShape: "timeseries",
		queries: [
			makeQueryDraft({
				id: "q1",
				name: "A",
				dataSource: "traces",
				aggregation: "count",
				...overrides,
			}),
		],
	})

const widget = (panelType: PanelType, dataSource: unknown, display: Record<string, unknown> = {}) => ({
	panelType,
	widget: {
		visualization:
			panelType === "line" || panelType === "bar" || panelType === "area"
				? ("chart" as const)
				: (panelType as never),
		dataSource: dataSource as never,
		display: display as never,
	},
})

describe("fatal — combinations that always render wrong", () => {
	// A funnel definition the query builder rejects would persist and then 400 on
	// every render, signed-in and shared alike, with nothing in the authoring
	// tool able to repair it. These are the builder's own three rules.
	describe("a product-event funnel definition the builder cannot compile", () => {
		const funnelWidget = (funnel: Record<string, unknown>) =>
			widget("funnel", makeProductEventsFunnelDataSource({ steps: [] as never }), { funnel })
		const step = (eventName: string) => ({ kind: "event", eventName })

		it("a non-positive conversion window", () => {
			const steps = [step("a"), step("b")]
			expect(
				Arr.join(validateWidgetRenderability(funnelWidget({ steps, windowSeconds: 0 })).fatal, " "),
			).toContain("windowSeconds")
		})
	})
})

describe("warnings — heuristics that must not block a restore", () => {
	it("a bare p95 on traces without valueField", () => {
		const { warnings } = validateWidgetRenderability(widget("line", querySource({ aggregation: "p95" })))
		expect(Arr.join(warnings, " ")).toContain("p95_duration")
	})
})

describe("document paths never block", () => {
	// `update_dashboard --dashboard_json` is the restore escape hatch. A legacy
	// board with an ungrouped pie and a "GB" unit has to round-trip, so even the
	// fatal rules come back as advisory text there.
	it("reports fatal and warning issues alike, as plain strings", () => {
		const warnings = collectDocumentRenderWarnings([
			{
				id: "w1",
				visualization: "stat",
				dataSource: querySource(),
				display: { unit: "GB" },
			},
			{
				id: "w2",
				visualization: "pie",
				dataSource: querySource(),
				display: {},
			},
		])
		expect(Arr.join(warnings, " ")).toContain("[w1]")
		expect(Arr.join(warnings, " ")).toContain("reduceToValue")
		expect(Arr.join(warnings, " ")).toContain("[w2]")
	})
})

describe("a promql data source", () => {
	it("needs a query, a reduction on a stat, and is refused on a list", () => {
		const empty = validateWidgetRenderability(widget("line", makePromqlDataSource({ query: " " })))
		expect(Arr.join(empty.fatal, " ")).toContain("needs a `query`")
		const stat = validateWidgetRenderability(
			widget("stat", makePromqlDataSource({ query: "up", displayType: "stat" })),
		)
		expect(Arr.join(stat.fatal, " ")).toContain("reduceToValue")
		const list = validateWidgetRenderability(widget("list", makePromqlDataSource({ query: "up" })))
		expect(Arr.join(list.fatal, " ")).toContain("cannot draw PromQL")
	})
})
