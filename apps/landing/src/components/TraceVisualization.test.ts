import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import renderer from "../effect-island/server"
import { init, step, TraceVisualization } from "./TraceVisualization"
import { type Message, type Model, TraceExplorerMessage } from "./trace-explorer/model"

const run = (messages: ReadonlyArray<Message>): Model => Arr.reduce(messages, init(), step)

describe("TraceVisualization island", () => {
	it("renders the frame, the tabs and the flow pane on the server", async () => {
		const { html } = await renderer.renderToStaticMarkup(
			TraceVisualization,
			{},
			{},
			{ hydrate: "visible" },
		)
		const text = Str.replace(/<[^>]+>/g, " ")(html)
		for (const label of [
			"/traces",
			"a3f8c1d2e5b7f901",
			"POST /checkout",
			"8 spans across 4 services",
			"Flow",
			"Waterfall",
			"Flamegraph",
			"Fit view",
		])
			expect(text).toContain(label)
		expect(html).toContain('data-testid="rf__wrapper"')
	})

	it("one selection across the tabs: a span selects, a second click on it clears it", () => {
		const selected = run([TraceExplorerMessage.SelectedSpan({ spanId: "span-3" })])
		expect(selected.selectedSpanId).toBe("span-3")
		const cleared = run([
			TraceExplorerMessage.SelectedSpan({ spanId: "span-3" }),
			TraceExplorerMessage.ClickedTab({ tab: "waterfall" }),
			TraceExplorerMessage.ClickedWaterfallRow({ spanId: "span-3" }),
		])
		expect(cleared).toEqual({ tab: "waterfall", selectedSpanId: null })
		const moved = run([
			TraceExplorerMessage.ClickedWaterfallRow({ spanId: "span-3" }),
			TraceExplorerMessage.ClickedTab({ tab: "flamegraph" }),
			TraceExplorerMessage.SelectedSpan({ spanId: "span-6" }),
		])
		expect(moved).toEqual({ tab: "flamegraph", selectedSpanId: "span-6" })
	})
})
