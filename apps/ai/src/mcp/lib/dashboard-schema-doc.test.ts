import { describe, expect, it } from "vitest"
import { Option, Predicate, Schema, Array as Arr, String as Str } from "effect"
import { DashboardWidgetSchema, WidgetDataSourceSchema } from "@maple/domain/http"
import {
	DASHBOARD_SCHEMA_SECTIONS,
	renderDashboardSchemaIndex,
	renderDashboardSchemaSection,
} from "./dashboard-schema-doc"

const decodeDataSource = Schema.decodeUnknownSync(WidgetDataSourceSchema)
const decodeWidget = Schema.decodeUnknownSync(DashboardWidgetSchema)

const allSections = () =>
	Arr.join(
		[renderDashboardSchemaIndex(), ...Arr.map(DASHBOARD_SCHEMA_SECTIONS, renderDashboardSchemaSection)],
		"\n",
	)

/** Every ```json fence in the generated doc. */
const jsonExamples = (markdown: string): ReadonlyArray<unknown> => {
	const blocks = Arr.fromIterable(Str.matchAll(/```json\n([\s\S]*?)\n```/g)(markdown))
	return Arr.map(blocks, ([, body = ""]) => JSON.parse(body))
}

describe("generated JSON examples decode", () => {
	// The test that would have caught the original drift on day one: the docs
	// taught the v2 `{ endpoint, params }` data source for months after the
	// decoders moved to the v3 `kind` union, so an agent following them exactly
	// produced a payload that could not decode.
	it("every data-source example is accepted by the live schema", () => {
		const examples = jsonExamples(renderDashboardSchemaSection("data_sources"))
		expect(examples.length).toBeGreaterThan(0)
		for (const example of examples) {
			// The whole-widget example decodes through the widget schema instead;
			// everything else in this section is a bare data source.
			const decode = Predicate.hasProperty(example, "dataSource") ? decodeWidget : decodeDataSource
			expect(() => decode(example)).not.toThrow()
		}
	})

	it("shows the product-event funnel definition on `display.funnel` with a derived route", () => {
		const doc = renderDashboardSchemaSection("data_sources")
		expect(doc).toContain("product_events_funnel")
		const funnel = Option.getOrThrow(
			Arr.findFirst(
				jsonExamples(doc),
				(example) =>
					Predicate.hasProperty(example, "dataSource") &&
					(example as { visualization?: string }).visualization === "funnel",
			),
		) as {
			dataSource: { endpoint?: string; params?: { steps?: unknown[] } }
			display: { funnel?: { steps?: unknown[] } }
		}
		expect(funnel.dataSource.endpoint).toBe("product_events_funnel")
		expect(funnel.dataSource.params?.steps).toEqual(funnel.display.funnel?.steps)
	})
})

describe("display guidance", () => {
	it("marks the display keys that are stored but never rendered", () => {
		const doc = renderDashboardSchemaSection("display")
		// Advertising an inert key is worse than omitting it: an agent sets
		// `yAxis.max` to fix a percent gauge and believes it worked.
		for (const key of ["yAxis.min", "seriesMapping", "colorOverrides", "gauge.style"]) {
			expect(doc).toContain(key)
		}
		expect(doc).toContain("Stored but not rendered")
	})
})

describe("no stale references", () => {
	// Each string here is a defect that actually shipped in the hand-written docs.
	const RETIRED = [
		"custom_query_builder_",
		"markdown_static",
		"raw_sql_chart",
		"list_dashboard_templates",
		"params.queries",
	]

	it("the generated doc names none of the retired identifiers", () => {
		const doc = allSections()
		for (const needle of RETIRED) {
			expect(doc).not.toContain(needle)
		}
	})
})
