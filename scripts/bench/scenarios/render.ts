/**
 * Render: the heavy pages loaded cold (first render), reloaded in place (re-render with an equal
 * answer), then scrolled or dragged (frames). Each page gets a large fixture.
 */
import type { FixtureProfile } from "../lib/fixtures"
import { dragFrames, heapMb, scrollFrames, timedStep, timeOrigin, type ContentCheck } from "../lib/measure"
import { clickButton, withPage, type Scenario, type ScenarioContext } from "../lib/scenario"

interface RenderCase {
	readonly name: string
	readonly path: string
	readonly profile: Partial<FixtureProfile>
	readonly content: ContentCheck
	/** Re-render through the page's own Reload button. */
	readonly reload: boolean
	readonly gesture: "scroll" | "pan" | "none"
	/** Where the gesture starts, in viewport pixels. */
	readonly point: { readonly x: number; readonly y: number }
}

export const RENDER_CASES: ReadonlyArray<RenderCase> = [
	{
		name: "logs list (2,000 rows)",
		path: "/logs",
		profile: { logRows: 2000 },
		content: { selector: "[role=listitem]", min: 20 },
		reload: true,
		gesture: "scroll",
		point: { x: 900, y: 650 },
	},
	{
		name: "traces list (1,000 traces)",
		path: "/traces",
		profile: { traceRows: 1000 },
		content: { selector: "[data-list-row]", min: 20 },
		reload: true,
		gesture: "scroll",
		point: { x: 900, y: 600 },
	},
	{
		name: "trace waterfall (5,000 spans)",
		path: "/traces/0af7651916cd43dd8448eb211c80319c",
		profile: { spansPerTrace: 5000, services: 24 },
		content: { selector: "[data-span-bar]", min: 20 },
		reload: false,
		gesture: "scroll",
		point: { x: 900, y: 750 },
	},
	{
		name: "service map (150 services, 400 edges)",
		path: "/service-map",
		profile: { services: 150, edges: 400 },
		content: { selector: "[data-nodeid]", min: 40 },
		reload: true,
		gesture: "pan",
		point: { x: 700, y: 600 },
	},
	{
		name: "services list (150 services, sparklines)",
		path: "/services",
		profile: { services: 150 },
		content: { selector: "[data-list-row]", min: 20 },
		reload: true,
		gesture: "scroll",
		point: { x: 900, y: 600 },
	},
	{
		name: "overview charts",
		path: "/",
		profile: { services: 60, seriesCount: 12 },
		content: { selector: "[data-chart-plot]", min: 4 },
		reload: false,
		gesture: "scroll",
		point: { x: 900, y: 500 },
	},
	{
		name: "metrics catalog (1,000 metrics)",
		path: "/metrics",
		profile: { metrics: 1000 },
		content: { selector: "button span[title].font-mono", min: 10 },
		reload: true,
		gesture: "scroll",
		point: { x: 900, y: 600 },
	},
]

const runCase = (context: ScenarioContext, item: RenderCase) =>
	withPage(context, item.name, item.profile, async (bench) => {
		const first = await timedStep(bench, item.content, async () => {
			await bench.page.goto(`${context.webUrl}${item.path}`)
			// Navigation start: the new document's clock origin.
			return timeOrigin(bench.page)
		})
		context.record(`${item.name} / first render`, { ...first, heapMb: await heapMb(bench.page) })
		if (item.reload) {
			const again = await timedStep(bench, item.content, () => clickButton(bench, "Reload"))
			context.record(`${item.name} / re-render (Reload)`, again)
		}
		if (item.gesture === "scroll") {
			context.record(`${item.name} / scroll`, await scrollFrames(bench, item.point, 30, 400))
		} else if (item.gesture === "pan") {
			context.record(
				`${item.name} / pan`,
				await dragFrames(bench, item.point, { x: item.point.x - 300, y: item.point.y - 200 }, 40),
			)
		}
	})

export const render: Scenario = {
	name: "render",
	description: "First render, re-render and scroll/pan frames on the heavy pages.",
	parity: "Real routes of both production builds; every API read is answered in the browser from the same seeded generator (lib/fixtures.ts), so both builds get byte-identical data for the same request.",
	run: async (context) => {
		for (const item of RENDER_CASES) await runCase(context, item)
	},
}
