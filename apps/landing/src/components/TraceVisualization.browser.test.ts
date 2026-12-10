import { afterEach, describe, expect, it, vi } from "vitest"
import { hydrateIsland, serverRendered } from "../effect-island/testing"
import { TraceVisualization } from "./TraceVisualization"
import { WATERFALL_ROWS } from "./trace-explorer/fixture"

const mounted: Array<HTMLElement> = []

afterEach(() => {
	for (const element of mounted.splice(0)) element.dispatchEvent(new Event("astro:unmount"))
	document.body.innerHTML = ""
})

const tab = (label: string) =>
	[...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((button) => button.textContent === label)
/** A waterfall row, found by its span's place in the fixture's row order. */
const row = (spanId: string) =>
	document.querySelectorAll<HTMLElement>('.divide-y > [role="button"]')[
		WATERFALL_ROWS.findIndex((entry) => entry.span.spanId === spanId)
	]
const bar = (spanId: string) => document.querySelector<HTMLElement>(`[data-flame-bar="${spanId}"]`)

describe("TraceVisualization island in the browser", () => {
	it("hydrates the server's frame, shares one selection across tabs and tears down on unmount", async () => {
		const element = await serverRendered(TraceVisualization, {})
		mounted.push(element)
		const flowTab = tab("Flow")
		await hydrateIsland(element, TraceVisualization, {})
		// The server's tab bar is the live one.
		expect(tab("Flow")).toBe(flowTab)

		tab("Waterfall")?.click()
		await vi.waitFor(() => expect(tab("Waterfall")?.getAttribute("aria-selected")).toBe("true"))
		const third = row("span-3")
		third?.click()
		await vi.waitFor(() => expect(row("span-3")?.getAttribute("aria-pressed")).toBe("true"))

		tab("Flamegraph")?.click()
		await vi.waitFor(() => expect(bar("span-3")).not.toBeNull())
		expect(bar("span-3")?.className).toContain("ring-primary")
		// A click on the selected bar clears the shared selection.
		bar("span-3")?.click()
		await vi.waitFor(() => expect(bar("span-3")?.className).not.toContain("ring-primary"))

		element.dispatchEvent(new Event("astro:unmount"))
		mounted.splice(0)
		await vi.waitFor(() => expect(flowTab?.isConnected).toBe(false))
	})
})
