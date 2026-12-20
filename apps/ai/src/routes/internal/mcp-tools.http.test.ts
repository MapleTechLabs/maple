import { describe, expect, it } from "vitest"
import { mapleToolCatalog, mapleToolCatalogFor } from "../../mcp/tools/registry"
import { publicMcpToolCatalog } from "./mcp-tools.http"
import { Array as Arr, Option } from "effect"

describe("publicMcpToolCatalog", () => {
	const { tools } = publicMcpToolCatalog()

	it("leaves out tools meant only for Maple's own agents", () => {
		const listed = new Set(Arr.map(tools, (tool) => tool.name))
		const agentOnly = Arr.filter(
			mapleToolCatalog,
			(tool) => tool.audience === "agent" || tool.audience === "internal",
		)
		expect.soft(agentOnly.length).toBeGreaterThan(0)
		for (const tool of agentOnly) expect.soft(listed.has(tool.name)).toBe(false)

		// carries each tool's read-only and destructive hints
		for (const tool of mapleToolCatalogFor("mcp")) {
			const listed = Option.getOrUndefined(Arr.findFirst(tools, (entry) => entry.name === tool.name))
			expect.soft(listed?.readOnly).toBe(tool.hints.readOnly)
			expect.soft(listed?.destructive).toBe(tool.hints.destructive === true)
		}
	})
})
