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
	{
		name: "pricing-calculator-datadog",
		html: () => foldkitIslandHtml(PricingCalculator, { competitor: "datadog" }),
	},
	{
		name: "pricing-calculator-dash0-compact",
		html: () => foldkitIslandHtml(PricingCalculator, { competitor: "dash0", compact: true }),
	},
	{ name: "pricing-comparison-calculator", html: () => foldkitIslandHtml(PricingComparisonCalculator, {}) },
	{ name: "trace-visualization", html: () => foldkitIslandHtml(TraceVisualization, {}) },
	{ name: "docs-search", html: () => foldkitIslandHtml(DocsSearch, {}) },
	{ name: "lightbox", html: () => foldkitIslandHtml(Lightbox, {}) },
	{ name: "live-cost-budgets", html: () => foldkitIslandHtml(LiveCostBudgets, {}) },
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
	{ name: "live-cost-statement", html: () => foldkitIslandHtml(LiveCostStatement, {}) },
	{ name: "live-errors", html: () => foldkitIslandHtml(LiveErrors, {}) },
	{ name: "live-logs-stream", html: () => foldkitIslandHtml(LiveLogsStream, {}) },
	{ name: "live-logs-volume-chart", html: () => foldkitIslandHtml(LiveLogsVolumeChart, {}) },
	{ name: "live-metrics", html: () => foldkitIslandHtml(LiveMetrics, {}) },
	{ name: "live-product-funnel", html: () => foldkitIslandHtml(LiveProductFunnel, {}) },
	{ name: "live-product-paths", html: () => foldkitIslandHtml(LiveProductPaths, {}) },
	{ name: "live-trace-waterfall", html: () => foldkitIslandHtml(LiveTraceWaterfall, {}) },
	{ name: "live-trace-waterfall-go", html: () => foldkitIslandHtml(LiveTraceWaterfall, { demo: "go" }) },
	{ name: "live-web-analytics", html: () => foldkitIslandHtml(LiveWebAnalytics, {}) },
]

describe("island server markup", () => {
	it.each(cases)("$name matches its baseline", async ({ name, html }) => {
		await expect(await html()).toMatchFileSnapshot(`./__parity__/${name}.html`)
	})
})
