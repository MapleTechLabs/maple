// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { componentHtml } from "@maple/views/testing/render"
import { Effect, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { NavBar } from "../components/NavBar"
import { PricingCalculator } from "../components/PricingCalculator"
import { PricingComparisonCalculator } from "../components/PricingComparisonCalculator"
import { TraceVisualization } from "../components/TraceVisualization"
import { DocsSearch } from "../components/docs/DocsSearch"
import { Lightbox } from "../components/lightbox/Lightbox"
import { LiveCostBudgets } from "../components/live/LiveCostBudgets"
import { LiveCostExplorer } from "../components/live/LiveCostExplorer"
import { LiveCostSources } from "../components/live/LiveCostSources"
import { LiveCostStatement } from "../components/live/LiveCostStatement"
import { LiveErrors } from "../components/live/LiveErrors"
import { LiveLogsStream } from "../components/live/LiveLogsStream"
import { LiveLogsVolumeChart } from "../components/live/LiveLogsVolumeChart"
import { LiveMetrics } from "../components/live/LiveMetrics"
import { LiveProductFunnel } from "../components/live/LiveProductFunnel"
import { LiveProductPaths } from "../components/live/LiveProductPaths"
import { LiveTraceWaterfall } from "../components/live/LiveTraceWaterfall"
import { LiveWebAnalytics } from "../components/live/LiveWebAnalytics"
import type { Island } from "./island"

const islandHtml = (island: Island, props: unknown): Promise<string> =>
	island.use((config) =>
		Effect.runPromise(Schema.decodeUnknownEffect(config.Props)(props)).then((decoded) =>
			componentHtml(config.component, decoded, Layer.empty),
		),
	)

const cases: ReadonlyArray<{ readonly name: string; readonly html: () => Promise<string> }> = [
	{ name: "nav-bar-en", html: () => islandHtml(NavBar, { locale: "en", stars: 1234 }) },
	{ name: "nav-bar-ja-no-stars", html: () => islandHtml(NavBar, { locale: "ja", stars: null }) },
	{
		name: "pricing-calculator-datadog",
		html: () => islandHtml(PricingCalculator, { competitor: "datadog" }),
	},
	{
		name: "pricing-calculator-dash0-compact",
		html: () => islandHtml(PricingCalculator, { competitor: "dash0", compact: true }),
	},
	{ name: "pricing-comparison-calculator", html: () => islandHtml(PricingComparisonCalculator, {}) },
	{ name: "trace-visualization", html: () => islandHtml(TraceVisualization, {}) },
	{ name: "docs-search", html: () => islandHtml(DocsSearch, {}) },
	{ name: "lightbox", html: () => islandHtml(Lightbox, {}) },
	{ name: "live-cost-budgets", html: () => islandHtml(LiveCostBudgets, {}) },
	{ name: "live-cost-explorer", html: () => islandHtml(LiveCostExplorer, {}) },
	{
		name: "live-cost-sources",
		html: () =>
			islandHtml(LiveCostSources, {
				availableLabel: "Available",
				plannedLabel: "Planned",
				docsLabel: "Docs",
			}),
	},
	{ name: "live-cost-statement", html: () => islandHtml(LiveCostStatement, {}) },
	{ name: "live-errors", html: () => islandHtml(LiveErrors, {}) },
	{ name: "live-logs-stream", html: () => islandHtml(LiveLogsStream, {}) },
	{ name: "live-logs-volume-chart", html: () => islandHtml(LiveLogsVolumeChart, {}) },
	{ name: "live-metrics", html: () => islandHtml(LiveMetrics, {}) },
	{ name: "live-product-funnel", html: () => islandHtml(LiveProductFunnel, {}) },
	{ name: "live-product-paths", html: () => islandHtml(LiveProductPaths, {}) },
	{ name: "live-trace-waterfall", html: () => islandHtml(LiveTraceWaterfall, {}) },
	{ name: "live-trace-waterfall-go", html: () => islandHtml(LiveTraceWaterfall, { demo: "go" }) },
	{ name: "live-web-analytics", html: () => islandHtml(LiveWebAnalytics, {}) },
]

describe("island server markup", () => {
	it.each(cases)("$name decodes props and renders HTML", async ({ html }) => {
		const rendered = await html()
		expect(rendered.length).toBeGreaterThan(0)
		expect(rendered).toContain("<")
	})
})
