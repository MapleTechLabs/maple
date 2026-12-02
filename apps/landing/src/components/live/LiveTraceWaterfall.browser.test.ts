import { describe, expect, it, vi } from "vitest"
import { hydrateIsland, serverRendered } from "../../effect-island/testing"
import { LiveTraceWaterfall } from "./LiveTraceWaterfall"

describe("Trace waterfall island in the browser", () => {
	it("adopts the server's rows instead of rebuilding them, then selects a clicked span", async () => {
		const element = await serverRendered(LiveTraceWaterfall, {})
		const serverRow = element.querySelector('[data-index="1"] [data-slot="selectable-row"]')
		expect(serverRow?.className).not.toContain("bg-primary-a1")

		await hydrateIsland(element, LiveTraceWaterfall, {})
		expect(element.querySelector('[data-index="1"] [data-slot="selectable-row"]')).toBe(serverRow)

		serverRow?.querySelector<HTMLElement>('[data-slot="pressable"]')?.click()
		await vi.waitFor(() =>
			expect(
				element.querySelector('[data-index="1"] [data-slot="selectable-row"]')?.className,
			).toContain("bg-primary-a1"),
		)
	})
})
