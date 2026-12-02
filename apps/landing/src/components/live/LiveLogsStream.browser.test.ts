import { describe, expect, it, vi } from "vitest"
import { hydrateIsland, serverRendered } from "../../effect-island/testing"
import { LiveLogsStream } from "./LiveLogsStream"

describe("Logs stream island in the browser", () => {
	it("adopts the server's rows instead of rebuilding them, then expands a clicked row", async () => {
		const element = await serverRendered(LiveLogsStream, {})
		const serverRow = element.querySelector('[data-index="3"]')
		expect(serverRow).not.toBeNull()

		await hydrateIsland(element, LiveLogsStream, {})
		expect(element.querySelector("script")).toBeNull()
		expect(element.querySelector('[data-index="3"]')).toBe(serverRow)

		const row = serverRow?.querySelector<HTMLElement>("[role=listitem]")
		row?.click()
		await vi.waitFor(() => expect(row?.hasAttribute("data-expanded")).toBe(true))
	})
})
