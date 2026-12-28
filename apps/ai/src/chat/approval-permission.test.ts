import { Array as Arr, String as Str } from "effect"
import { expect, it } from "vitest"
import { MCP_TOOL_MODULES } from "../mcp/tool-modules.generated"
import { approvalPermission } from "./approval-permission"

// The web app locks a proposal's buttons by this name rule (`decidePermission` in `view-cards.ts`),
// since it does not load the tool list.
it("names every tool that builds dashboards after them, and no other that changes something", () => {
	const mismatched = Arr.filter(
		MCP_TOOL_MODULES,
		(entry) =>
			!entry.readOnly &&
			(approvalPermission(entry.name) === "dashboards:edit") !== Str.includes("dashboard")(entry.name),
	)
	expect(Arr.map(mismatched, (entry) => entry.name)).toEqual([])
})
