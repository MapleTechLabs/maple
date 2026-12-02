// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The correlation strips against their Foldkit original (`page/infra/kit/correlation-strips`), which
// stays while Foldkit infra-integration pages use it.
import * as FoldkitChart from "@maple/views/charts/chart"
import * as FoldkitInfraChart from "@maple/views/charts/infra-metric-chart"
import { MountLinkedCursor } from "@maple/views/charts/linked-cursor"
import { effectUiHtml, parityDifference } from "@maple/views/parity/render"
import { Array as Arr, Option, Record as Rec, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { correlationStrips, type StripSeries as FoldkitStrip } from "../../page/infra/kit/correlation-strips"
import { buildCommitMarkers } from "../../page/kit/service-metrics/marker-layout"
import { markerLayout } from "../../page/kit/service-metrics/markers"
import { CorrelationStrips, stripChartId } from "./CorrelationStrips"

const START = Date.parse("2026-10-24T14:00:00Z")
const bucket = (minute: number) => new Date(START + minute * 60_000).toISOString()
const BUCKETS = Array.from({ length: 30 }, (_, minute) => bucket(minute))

const PLOT: FoldkitChart.PlotGeometry = {
	x: 48,
	y: 8,
	width: 600,
	height: 80,
	domainStartMs: START,
	domainEndMs: START + 29 * 60_000,
	rangeStart: 48,
	rangeEnd: 648,
}

type Base = Omit<FoldkitStrip, "summary">

const STRIPS: ReadonlyArray<Base> = [
	{
		id: "p99",
		label: "p99 latency",
		source: "from spans",
		unit: "milliseconds",
		rows: Arr.map(BUCKETS, (b, i) => ({ bucket: b, attributeValue: "", value: 100 + i })),
	},
	{
		id: "cpu",
		label: "CPU of limit",
		source: "worst pod · api",
		unit: "percent",
		showThreshold: true,
		rows: Arr.map(BUCKETS, (b, i) => ({ bucket: b, attributeValue: "", value: 0.4 + i / 100 })),
	},
	{
		id: "split",
		label: "Requests",
		source: "by status",
		unit: "rate",
		stacked: true,
		colors: { "5xx": "--severity-error" },
		rows: Arr.flatMap(BUCKETS, (b, i) => [
			{ bucket: b, attributeValue: "2xx", value: 20 + i },
			{ bucket: b, attributeValue: "5xx", value: i % 3 },
		]),
	},
	{ id: "empty", label: "Restarts", source: "kube", unit: "count", rows: [] },
]

const DEPLOYS = buildCommitMarkers(
	Array.from({ length: 3 }, (_, index) => ({
		bucket: bucket(index * 9 + 2),
		commitSha: `${Str.padStart(2, "0")(String(index))}9b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c`,
		count: 10,
		errorCount: 0,
	})),
	BUCKETS,
)

type Case = Readonly<{
	isWaiting?: boolean
	withSummary?: boolean
	deploys?: boolean
	plot?: boolean
}>

const ignore = () => null

const foldkitView = (h: HtmlBuilder<unknown>, c: Case) => {
	const charts: Record<string, FoldkitChart.Model> = Rec.fromEntries(
		Arr.map(STRIPS, (s) => [
			stripChartId(s),
			{ ...FoldkitChart.init(), plot: c.plot === true ? Option.some(PLOT) : Option.none() },
		]),
	)
	const strips: ReadonlyArray<FoldkitStrip> = Arr.map(STRIPS, (s) =>
		c.withSummary === true ? { ...s, summary: [h.span([], ["peak ", s.label])] } : s,
	)
	return correlationStrips(h, {
		strips,
		xDomain: BUCKETS,
		isWaiting: c.isWaiting === true,
		theme: {},
		timeZone: "UTC",
		mountCursor: h.OnMount(MountLinkedCursor()),
		// No markers draws as no deploys at all.
		deploys: {
			markers: c.deploys === true ? DEPLOYS : [],
			plotOf: (id) => charts[id]?.plot ?? Option.none(),
		},
		chart: (chartId, inputs) =>
			h.submodel({
				slotId: chartId,
				model: charts[chartId] ?? FoldkitChart.init(),
				view: FoldkitInfraChart.view,
				toParentMessage: ignore,
				viewInputs: { ...inputs, chartId },
			}),
	})
}

describe("correlation strips parity", () => {
	it.each([
		["last-value legends", {}],
		["window summaries", { withSummary: true }],
		["refreshing", { isWaiting: true }],
		["deploys before the plot reports", { deploys: true }],
		["deploys over the reported plot", { deploys: true, plot: true }],
	] as const)("%s", async (_, c: Case) => {
		const charts = Rec.fromEntries(
			Arr.map(STRIPS, (s) => [
				stripChartId(s),
				{ ...FoldkitChart.init(), plot: c.plot === true ? Option.some(PLOT) : Option.none() },
			]),
		)
		expect(
			await parityDifference(
				(h) => foldkitView(h, c),
				(h) =>
					CorrelationStrips(h, {
						strips: Arr.map(STRIPS, (s) =>
							c.withSummary === true
								? { ...s, summary: [h.span.children("peak ", s.label)] }
								: s,
						),
						xDomain: BUCKETS,
						isWaiting: c.isWaiting,
						theme: {},
						timeZone: "UTC",
						deploys: c.deploys === true ? DEPLOYS : undefined,
						charts,
						onChart: ignore,
						onLinkedCursor: ignore,
					}),
			),
		).toBeNull()
	})

	it("draws the deploy labels once, above the strips, and a dash through each plotted strip", async () => {
		const charts = Rec.fromEntries(
			Arr.map(STRIPS, (s) => [stripChartId(s), { ...FoldkitChart.init(), plot: Option.some(PLOT) }]),
		)
		const html = await effectUiHtml((h) =>
			CorrelationStrips(h, {
				strips: STRIPS,
				xDomain: BUCKETS,
				theme: {},
				timeZone: "UTC",
				deploys: DEPLOYS,
				charts,
				onChart: ignore,
				onLinkedCursor: ignore,
			}),
		)
		const layout = markerLayout(DEPLOYS, PLOT)
		expect(layout.groups.length).toBeGreaterThan(0)
		expect(Str.split(html, "data-commit-marker-label").length - 1).toBe(layout.groups.length)
		// Three plotted strips (the empty one draws its empty state), each with every deploy's dash.
		expect(Str.split(html, "data-commit-marker-dash").length - 1).toBe(3 * DEPLOYS.length)
	})
})
