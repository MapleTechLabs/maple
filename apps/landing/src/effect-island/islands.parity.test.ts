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
import { foldkitIslandHtml, islandHtml } from "./parity"

/**
 * Every island's server markup, per props an `.astro` file passes, held to what the Foldkit island
 * rendered (`__parity__/<case>.html`). A ported island's case renders the Effect UI island instead;
 * an intended difference is a baseline update with its reason next to the case.
 */
const cases: ReadonlyArray<{ readonly name: string; readonly html: () => Promise<string> }> = [
	{ name: "nav-bar-en", html: () => foldkitIslandHtml(NavBar, { locale: "en", stars: 1234 }) },
	{ name: "nav-bar-ja-no-stars", html: () => foldkitIslandHtml(NavBar, { locale: "ja", stars: null }) },
	// Updated: the volume sliders step by 10, not 50, so their defaults (100, 500) sit on the step grid;
	// the browser snapped them to 110 and 510, and Effect UI's hydration reprices what the field holds.
	{
		name: "pricing-calculator-datadog",
		html: () => islandHtml(PricingCalculator, { competitor: "datadog" }),
	},
	{
		name: "pricing-calculator-dash0-compact",
		html: () => islandHtml(PricingCalculator, { competitor: "dash0", compact: true }),
	},
	{ name: "pricing-comparison-calculator", html: () => islandHtml(PricingComparisonCalculator, {}) },
	{ name: "trace-visualization", html: () => foldkitIslandHtml(TraceVisualization, {}) },
	{ name: "docs-search", html: () => foldkitIslandHtml(DocsSearch, {}) },
	{ name: "lightbox", html: () => foldkitIslandHtml(Lightbox, {}) },
	{ name: "live-cost-budgets", html: () => islandHtml(LiveCostBudgets, {}) },
	{ name: "live-cost-explorer", html: () => foldkitIslandHtml(LiveCostExplorer, {}) },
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
	{ name: "live-errors", html: () => foldkitIslandHtml(LiveErrors, {}) },
	{ name: "live-logs-stream", html: () => islandHtml(LiveLogsStream, {}) },
	{ name: "live-logs-volume-chart", html: () => foldkitIslandHtml(LiveLogsVolumeChart, {}) },
	{ name: "live-metrics", html: () => foldkitIslandHtml(LiveMetrics, {}) },
	{ name: "live-product-funnel", html: () => islandHtml(LiveProductFunnel, {}) },
	{ name: "live-product-paths", html: () => islandHtml(LiveProductPaths, {}) },
	{ name: "live-trace-waterfall", html: () => islandHtml(LiveTraceWaterfall, {}) },
	{ name: "live-trace-waterfall-go", html: () => islandHtml(LiveTraceWaterfall, { demo: "go" }) },
	{ name: "live-web-analytics", html: () => foldkitIslandHtml(LiveWebAnalytics, {}) },
]

describe("island server markup", () => {
	it.each(cases)("$name matches its baseline", async ({ name, html }) => {
		await expect(await html()).toMatchFileSnapshot(`./__parity__/${name}.html`)
	})
})
