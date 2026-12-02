// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The data table, chart card, metric grid, expand footer and integration empty state, each held to
// its Foldkit original.
import { parityDifference, effectUiHtml } from "@maple/views/parity/render"
import { pipe, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { chartCard, chartCardMessage } from "../../page/kit/chart-card"
import { columnHead, dataTable, dataTableEmpty, skeletonRows } from "../../page/kit/data-table"
import {
	integrationEmpty,
	integrationEmptyCard,
	integrationEmptyFeatures,
	integrationEmptyFooter,
	integrationEmptyHint,
	integrationEmptyMedia,
} from "../../page/kit/integration-empty"
import { providerBrand } from "../../page/kit/providers"
import { METRIC_TILE as FOLDKIT_TILE, metricGrid, statRailItem } from "../../page/kit/stat-rail"
import { ChartCard, ChartCardMessage } from "./ChartCard"
import { ColumnHead, DataTable, DataTableEmpty, SkeletonRows } from "./DataTable"
import { ExpandTableFooter } from "./ExpandTableFooter"
import {
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyFooter,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "./IntegrationEmpty"
import { METRIC_TILE, MetricGrid, StatRailItem } from "./StatRail"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/table-kit-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

const SORTS = [
	undefined,
	{ isActive: true, dir: "asc" as const, onSort: "sort" },
	{ isActive: false, dir: "desc" as const },
]

describe("data table parity", () => {
	it("column heads: plain, hinted, sortable, inert, as a table", async () => {
		for (const sort of SORTS) {
			for (const isTable of [false, true]) {
				for (const tooltip of [undefined, "What it means"]) {
					const options = {
						label: "Clicks",
						width: "w-20",
						align: "right" as const,
						sort,
						isTable,
						tooltip,
					}
					expect(
						await parityDifference(
							(h) => columnHead(h, options),
							(h) => ColumnHead(h, options),
						),
					).toBeNull()
				}
			}
		}
	})

	it("the frame: plain, waiting, capped, as a table", async () => {
		const cases = [
			{ ariaLabel: "Queries" },
			{ ariaLabel: "Queries", isWaiting: true, maxHeight: "360px", stickySurfaceClass: "bg-card" },
			{ ariaLabel: "Queries", isTable: true, className: "mt-2" },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) => dataTable(h, options, [h.span([], ["Head"])], [h.div([], ["Row"])]),
					(h) => DataTable(h, options, [h.span.children("Head")], [h.div.children("Row")]),
				),
			).toBeNull()
		}
	})

	it("the empty line, with a description and a way out", async () => {
		const cases = [{}, { description: "Try a wider window." }, { onClear: "clear", clearLabel: "Clear" }]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) => dataTableEmpty(h, ["No rows"], options),
					(h) => DataTableEmpty(h, ["No rows"], options),
				),
			).toBeNull()
		}
	})

	it("skeleton rows", async () => {
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						skeletonRows(h, 3, () => [h.span([], ["x"])]),
					),
				(h) => h.div.children(...SkeletonRows(h, 3, () => [h.span.children("x")])),
			),
		).toBeNull()
	})
})

describe("chart card, metric grid and footer parity", () => {
	it("chart cards: titled with a legend, bare, headless", async () => {
		const cases = [
			{ title: "Visitors", description: "Per day", legend: "Legend" },
			{ title: "Visitors", bare: true, className: "mt-2" },
			{},
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) =>
						chartCard(
							h,
							{
								...options,
								legend:
									options.legend === undefined ? undefined : h.span([], [options.legend]),
							},
							[chartCardMessage(h, "Nothing")],
						),
					(h) =>
						ChartCard(
							h,
							{
								...options,
								legend:
									options.legend === undefined
										? undefined
										: h.span.children(options.legend),
							},
							[ChartCardMessage(h, "Nothing")],
						),
				),
			).toBeNull()
		}
	})

	it("the metric grid with its tiles", async () => {
		for (const isBusy of [false, true]) {
			expect(
				await parityDifference(
					(h) =>
						metricGrid(h, { isBusy }, [
							statRailItem(h, { eyebrow: "Visitors", value: "181", ...FOLDKIT_TILE }),
						]),
					(h) =>
						MetricGrid(h, { isBusy }).children(
							StatRailItem(h, { eyebrow: "Visitors", value: "181", ...METRIC_TILE }),
						),
				),
			).toBeNull()
		}
	})

	it("the expand footer", async () => {
		await expectHeld((h) => ExpandTableFooter(h, { onClick: "open", count: "42 queries" }))
	})
})

describe("integration empty parity", () => {
	it("the feature row, then the card with its media, hint and footer", async () => {
		const brand = providerBrand("google-search-console")
		const features = [
			{
				label: "Queries",
				title: "What people searched",
				description: "Every query Google showed you for.",
			},
			{ label: "Pages", title: "Where they landed", description: "With the sessions that followed." },
		]
		expect(
			await parityDifference(
				(h) =>
					integrationEmpty(
						h,
						[
							integrationEmptyFeatures(h, features),
							integrationEmptyCard(h, [
								integrationEmptyMedia(h, brand),
								integrationEmptyHint(h, ["Connect it."]),
								integrationEmptyFooter(h, ["Read only."]),
							]),
						],
						"mt-2",
					),
				(h) =>
					IntegrationEmpty(h, "mt-2").children(
						IntegrationEmptyFeatures(h, features),
						IntegrationEmptyCard(h).children(
							IntegrationEmptyMedia(h, brand),
							IntegrationEmptyHint(h, ["Connect it."]),
							IntegrationEmptyFooter(h, ["Read only."]),
						),
					),
			),
		).toBeNull()
	})
})
