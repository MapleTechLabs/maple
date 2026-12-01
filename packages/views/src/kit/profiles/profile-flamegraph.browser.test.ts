// @effect-diagnostics experimentalApiUsage:off
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Fiber, Layer, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { ProfileFlamegraph } from "./ProfileFlamegraph"

// The flame chart in Chromium on the real browser host: the Mount builds the canvas chart inside
// the element the view drew, the chart's keyboard selection comes back as the selected frame's
// details, and Escape clears it.

const STACKS = [
	{
		frames: ["main", "handle", "query"],
		files: ["/app/src/main.ts", "/app/src/handle.ts", "/app/src/query.ts"],
		lines: [1, 20, 300],
		value: 60_000_000,
	},
	{
		frames: ["main", "render"],
		files: ["/app/src/main.ts", "/app/src/render.ts"],
		lines: [1, 4],
		value: 40_000_000,
	},
]

const Host = Html.component({ name: "FlameHost", model: Schema.Struct({}), message: Schema.Never }).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div.attr("id", "frame").children(
			ProfileFlamegraph(h, {
				props: {
					id: "browser-flame",
					input: { stacks: STACKS, totalValue: 100_000_000 },
					unit: "nanoseconds",
					scope: "all",
				},
			}),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
})

const start = () => {
	const root = document.createElement("div")
	root.style.width = "800px"
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false }))))
}

const surface = () => document.querySelector<HTMLElement>("[role='application']")
const press = (target: HTMLElement, key: string) =>
	target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))

describe("profile flame chart in the browser", () => {
	test("mounts the canvas chart in the element the view drew, on the published props", async () => {
		start()
		await vi.waitFor(() => expect(surface()?.querySelectorAll("canvas").length).toBe(2))
		expect(document.getElementById("frame")?.contains(surface())).toBe(true)
		expect(surface()?.getAttribute("data-flame-revision")).not.toBeNull()
	})

	test("a frame picked from the keyboard shows its details; Escape clears it", async () => {
		start()
		await vi.waitFor(() => expect(surface()?.querySelectorAll("canvas").length).toBe(2))
		const element = surface()
		if (element === null) throw new Error("no chart")
		element.focus()
		press(element, "ArrowDown")
		await vi.waitFor(() => expect(document.body.textContent).toContain("Of profile"))
		press(element, "Escape")
		await vi.waitFor(() => expect(document.body.textContent).not.toContain("Of profile"))
	})
})
