import { DateTime, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { bucketLabel, hrefOfView, sessionHref, tabSearch, tracesHref, userHref, widerPreset } from "./shared"

const window = (days: number) => ({
	startTime: "2026-08-01 00:00:00",
	endTime: Str.slice(
		0,
		19,
	)(
		Str.replace(
			"T",
			" ",
		)(DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 7, 1) + days * 86_400_000))),
	),
})

describe("widerPreset", () => {
	it("offers the first preset longer than the window shown", () => {
		expect(widerPreset(window(1), undefined)).toBe("1w")
		expect(widerPreset(window(7), undefined)).toBe("1mo")
		expect(widerPreset(window(30), undefined)).toBe("3mo")
	})

	it("steps from the preset shown, though snapping left its window a little short", () => {
		const snappedWeek = { startTime: "2026-08-01 06:00:00", endTime: "2026-08-08 00:00:00" }
		expect(widerPreset(snappedWeek, "1w")).toBe("1mo")
		expect(widerPreset(window(90), "3mo")).toBeUndefined()
	})

	it("never narrows a long custom range, and stops at three months", () => {
		expect(widerPreset(window(90), undefined)).toBeUndefined()
		expect(widerPreset(window(120), undefined)).toBeUndefined()
	})
})

describe("the hub's links", () => {
	it("round-trips a session id that needs encoding", () => {
		expect(hrefOfView({ _tag: "Session", service: "docs-mcp", sessionId: "a/b c" }, {})).toBe(
			"/mcp-servers/docs-mcp/sessions/a%2Fb%20c",
		)
	})

	it("links a session with only the time range", () => {
		expect(
			sessionHref("docs-mcp", "7f3c9a2e", {
				client: "Cursor",
				q: "7f3c",
				failing: true,
				timePreset: "1w",
			}),
		).toBe("/mcp-servers/docs-mcp/sessions/7f3c9a2e?timePreset=1w")
	})

	it("links a session's user to their page over the same window", () => {
		expect(userHref("user/42 a", { client: "Cursor", timePreset: "24h" })).toBe(
			"/users/user/42%20a?timePreset=24h",
		)
	})

	it("carries the window and client selection between a server's tabs, not the search box", () => {
		const search = { timePreset: "1w", client: "Cursor", q: "run", metric: "duration" as const }
		expect(hrefOfView({ _tag: "Sessions", service: "docs-mcp" }, tabSearch(search))).toBe(
			"/mcp-servers/docs-mcp/sessions?timePreset=1w&client=Cursor",
		)
	})

	it("links into /traces pre-filtered to MCP server spans", () => {
		const href = decodeURIComponent(
			tracesHref({
				service: "maple-ai",
				tool: "run_sql",
				errorType: "rate_limited",
				search: { timePreset: "24h" },
			}),
		)
		expect(href).toContain("/traces?")
		expect(href).toContain('services=["maple-ai"]')
		expect(href).toContain("rootOnly=false")
		expect(href).toContain("timePreset=24h")
		expect(href).toContain('"key":"mcp.method.name","value":"tools/call"')
		expect(href).toContain('"key":"gen_ai.tool.name","value":"run_sql"')
		expect(href).toContain('"key":"error.type","value":"rate_limited"')
	})

	it("uses an exists attribute filter and default 24h window when linking to all failed MCP calls", () => {
		const href = decodeURIComponent(tracesHref({ service: "maple-ai", failingOnly: true, search: {} }))
		expect(href).toContain("timePreset=24h")
		expect(href).toContain('"key":"error.type","value":"","matchMode":"exists"')
	})

	it("preserves custom time bounds without forcing timePreset", () => {
		const href = decodeURIComponent(
			tracesHref({
				service: "maple-ai",
				search: { startTime: "2026-10-30 00:00:00", endTime: "2026-11-01 00:00:00" },
			}),
		)
		expect(href).toContain("startTime=2026-10-30+00:00:00")
		expect(href).not.toContain("timePreset=")
	})

	it("filters unnamed tool error groups by absent/empty gen_ai.tool.name", () => {
		const href = decodeURIComponent(
			tracesHref({ service: "maple-ai", tool: null, errorType: "timeout", search: {} }),
		)
		expect(href).toContain('"key":"gen_ai.tool.name","value":"","matchMode":"exists","negated":true')
		expect(href).toContain('"key":"error.type","value":"timeout"')
	})

	it("matches multiple error codes with an or clause", () => {
		const href = decodeURIComponent(
			tracesHref({ service: "maple-ai", errorTypes: ["-32603", "-32602"], search: {} }),
		)
		expect(href).toContain(
			'"key":"error.type","value":"-32603","or":[{"key":"error.type","value":"-32602"}]',
		)
	})

	it("carries toolbar client, tool search, and failing filters into tool-call trace links", () => {
		const href = decodeURIComponent(
			tracesHref({
				service: "maple-ai",
				search: { client: "curl", q: "sql", failing: true },
			}),
		)
		expect(href).toContain('"key":"gen_ai.tool.name","value":"sql","matchMode":"contains"')
		expect(href).toContain(
			'"key":"vercel.rpc.client.name","value":"curl","matchMode":"contains","or":[{"key":"user_agent.original","value":"curl/","matchMode":"contains"}]',
		)
		expect(href).toContain('"key":"error.type","value":"","matchMode":"exists"')
	})

	it("excludes overlapping RPC labels when matching Claude case-insensitively", () => {
		const href = decodeURIComponent(
			tracesHref({
				service: "maple-ai",
				search: { client: "Claude" },
			}),
		)
		expect(href).toContain('"key":"vercel.rpc.client.name","value":"claude","matchMode":"contains"')
		expect(href).toContain(
			'"key":"vercel.rpc.client.name","value":"claude-code","matchMode":"contains","negated":true',
		)
	})

	it("carries the toolbar client kind filter into tool-call trace links", () => {
		const scriptHref = decodeURIComponent(
			tracesHref({
				service: "maple-ai",
				search: { kind: "script" },
			}),
		)
		expect(scriptHref).toContain('"key":"vercel.rpc.client.name","value":"curl","matchMode":"contains"')
		expect(scriptHref).toContain('"key":"user_agent.original","value":"curl/","matchMode":"contains"')
		expect(scriptHref).not.toContain('"value":"claude-code"')

		const unknownHref = decodeURIComponent(
			tracesHref({
				service: "maple-ai",
				search: { kind: "unknown" },
			}),
		)
		expect(unknownHref).toContain(
			'"key":"vercel.rpc.client.name","value":"claude-code","matchMode":"contains","negated":true',
		)
		expect(unknownHref).toContain(
			'"key":"user_agent.original","value":"curl/","matchMode":"contains","negated":true',
		)
	})
})

describe("bucketLabel", () => {
	it("names the bucket widths the charts actually use", () => {
		expect(bucketLabel(900)).toBe("15m")
		expect(bucketLabel(3_600)).toBe("1h")
		expect(bucketLabel(6_300)).toBe("1h 45m")
		expect(bucketLabel(86_400)).toBe("1d")
	})
})
