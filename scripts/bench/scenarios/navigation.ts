/**
 * Navigation: one cold load, then client-side link clicks across the app (click to the new page's
 * content painted and settled), then Back and Forward through the history it built.
 */
import { timedStep, timeOrigin, type ContentCheck } from "../lib/measure"
import { clickLink, registerDashboard, withPage, type Scenario } from "../lib/scenario"
import { boardDocument } from "../lib/boards"

interface Stop {
	readonly path: string
	readonly content: ContentCheck
}

const STOPS: ReadonlyArray<Stop> = [
	{ path: "/services", content: { selector: "[data-list-row]", min: 20, heading: "Services" } },
	{ path: "/logs", content: { selector: "[role=listitem]", min: 20, heading: "Logs" } },
	{ path: "/traces", content: { selector: "[data-list-row]", min: 20, heading: "Traces" } },
	{ path: "/traces/0af7651916cd43dd8448eb211c80319c", content: { selector: "[data-span-bar]", min: 20 } },
	{ path: "/metrics", content: { selector: "button span[title].font-mono", min: 10, heading: "Metrics" } },
	{ path: "/service-map", content: { selector: "[data-nodeid]", min: 20, heading: "Service map" } },
	{ path: "/errors", content: { selector: "[role=tab]", min: 1, heading: "Errors" } },
	{
		path: "/dashboards",
		content: { selector: "a[href='/dashboards/dash_nav']", min: 1, heading: "Dashboards" },
	},
	{ path: "/dashboards/dash_nav", content: { selector: "[data-grid-item]", min: 8 } },
	{ path: "/", content: { selector: "[data-chart-plot]", min: 4, heading: "Overview" } },
	{ path: "/services/checkout", content: { selector: "h1", min: 1, heading: "checkout" } },
]

/** Back three times, then Forward twice; each lands on a stop visited above. */
const HISTORY: ReadonlyArray<{ readonly direction: "back" | "forward"; readonly lands: number }> = [
	{ direction: "back", lands: STOPS.length - 2 },
	{ direction: "back", lands: STOPS.length - 3 },
	{ direction: "back", lands: STOPS.length - 4 },
	{ direction: "forward", lands: STOPS.length - 3 },
	{ direction: "forward", lands: STOPS.length - 2 },
]

export const navigation: Scenario = {
	name: "navigation",
	description: "Client navigation across 11 routes (link click to content painted), then back/forward.",
	parity: "Same route list, same in-page link element (a synthetic <a> clicked inside the page, so neither build's sidebar layout matters), same stubbed answers; the dashboard is the same generated document on the stubbed Electric shape.",
	run: async (context) => {
		registerDashboard("dash_nav", boardDocument({ id: "dash_nav", tiles: 12, tableRows: 25 }))
		await withPage(context, "navigation", {}, async (bench) => {
			const [first, ...rest] = STOPS
			if (first === undefined) return
			const load = await timedStep(bench, first.content, async () => {
				await bench.page.goto(`${context.webUrl}${first.path}`)
				return timeOrigin(bench.page)
			})
			context.record(`cold load ${first.path}`, load)
			for (const stop of rest) {
				const step = await timedStep(bench, { ...stop.content, path: stop.path }, () =>
					clickLink(bench, stop.path),
				)
				context.record(`click -> ${stop.path}`, step)
			}
			for (const move of HISTORY) {
				const stop = STOPS[move.lands]
				if (stop === undefined) continue
				const step = await timedStep(bench, { ...stop.content, path: stop.path }, () =>
					bench.page.evaluate((direction) => {
						const start = performance.timeOrigin + performance.now()
						if (direction === "back") history.back()
						else history.forward()
						return start
					}, move.direction),
				)
				context.record(`${move.direction} -> ${stop.path}`, step)
			}
		})
	},
}
