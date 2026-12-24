import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { mcpToolGroupOf } from "./mcp-tool-groups"

const placed = (names: ReadonlyArray<string>) => Arr.dedupe(Arr.map(names, mcpToolGroupOf))

describe("mcpToolGroupOf", () => {
	it("gives each product area its own group, so none of them is filed under Other", () => {
		expect(placed(["who_is_on_call", "list_oncall_schedules", "manage_escalation_chain"])).toEqual([
			"alerts",
		])
		expect(placed(["inspect_slo", "list_slos", "manage_uptime_monitor"])).toEqual(["reliability"])
		expect(placed(["get_status_page", "manage_status_page"])).toEqual(["status"])
		expect(placed(["inspect_security_finding", "list_security_audit_runs"])).toEqual(["security"])
		expect(placed(["create_probe", "list_probe_targets"])).toEqual(["probes"])
		expect(placed(["search_console_pages", "search_console_queries"])).toEqual(["search_console"])
		expect(placed(["list_mcp_servers", "get_evaluation_scores"])).toEqual(["agents"])
	})

	it("settles names that carry another group's word", () => {
		expect(mcpToolGroupOf("onboarding_status_update")).toBe("setup")
		expect(mcpToolGroupOf("query_data_source")).toBe("query")
		expect(mcpToolGroupOf("manage_ingest_source")).toBe("setup")
		expect(mcpToolGroupOf("link_pull_request")).toBe("source")
		expect(mcpToolGroupOf("list_error_incidents")).toBe("errors")
	})
})
