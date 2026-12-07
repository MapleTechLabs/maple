import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { clientMarkOf, errorReasonPlot } from "./view-data"

const iconOf = (name: string) => clientMarkOf(name).icon

describe("clientMarkOf", () => {
	it("matches a client family by the name's first word", () => {
		expect(iconOf("Claude Code")).toBe("ClaudeIcon")
		expect(iconOf("codex-mcp-client")).toBe("OpenAiIcon")
		expect(iconOf("Python-urllib")).toBe("PythonIcon")
		expect(iconOf("Python (httpx)")).toBe("PythonIcon")
		expect(iconOf("Node (undici)")).toBe("NodejsIcon")
		expect(iconOf("VS Code")).toBe("VsCodeIcon")
	})

	it("does not match a family on a prefix inside a longer word", () => {
		expect(iconOf("google-gemini")).toBe("GlobeIcon")
		expect(iconOf("cursorless")).toBe("GlobeIcon")
	})

	it("gives Maple's own callers the Maple mark", () => {
		expect(iconOf("executor")).toBe("MapleMark")
		expect(iconOf("estate-console")).toBe("MapleMark")
	})

	it("falls back to a muted globe for an unknown client", () => {
		expect(clientMarkOf("deploy-check")).toEqual({
			icon: "GlobeIcon",
			className: "text-muted-foreground",
		})
	})

	it("gives AI SDK and OpenCode recognizable marks", () => {
		expect(iconOf("AI SDK")).toBe("SquareSparkleIcon")
		expect(iconOf("OpenCode")).toBe("SquareTerminalIcon")
	})
})

describe("errorReasonPlot", () => {
	const b1 = Date.UTC(2026, 10, 1, 10, 0)
	const b2 = Date.UTC(2026, 10, 1, 10, 15)

	it("keeps top 4 error reasons and folds the rest into Other", () => {
		const plot = errorReasonPlot(
			[
				{ bucket: b1, errorType: "rate_limited", count: 10 },
				{ bucket: b1, errorType: "tool_error", count: 8 },
				{ bucket: b2, errorType: "timeout", count: 6 },
				{ bucket: b2, errorType: "forbidden", count: 4 },
				{ bucket: b2, errorType: "-32603", count: 2 },
				{ bucket: b2, errorType: "upstream_error", count: 1 },
			],
			[b1, b2],
		)
		expect(Arr.map(plot.series, (s) => s.label)).toEqual([
			"rate_limited",
			"tool_error",
			"timeout",
			"forbidden",
			"Other",
		])
		expect(plot.rows).toEqual([
			{
				bucket: "2026-11-01 10:00:00",
				reason_0: 10,
				reason_1: 8,
				reason_2: 0,
				reason_3: 0,
				reason_other: 0,
			},
			{
				bucket: "2026-11-01 10:15:00",
				reason_0: 0,
				reason_1: 0,
				reason_2: 6,
				reason_3: 4,
				reason_other: 3,
			},
		])
	})

	it("keeps telemetry error names like 'bucket' and '__other__' isolated from chart keys", () => {
		const plot = errorReasonPlot(
			[
				{ bucket: b1, errorType: "bucket", count: 5 },
				{ bucket: b1, errorType: "__other__", count: 4 },
				{ bucket: b1, errorType: "timeout", count: 3 },
				{ bucket: b1, errorType: "forbidden", count: 2 },
				{ bucket: b1, errorType: "tail_error", count: 1 },
			],
			[b1],
		)
		expect(Arr.map(plot.series, (s) => s.label)).toEqual([
			"bucket",
			"__other__",
			"timeout",
			"forbidden",
			"Other",
		])
		expect(plot.rows).toEqual([
			{
				bucket: "2026-11-01 10:00:00",
				reason_0: 5,
				reason_1: 4,
				reason_2: 3,
				reason_3: 2,
				reason_other: 1,
			},
		])
	})

	it("returns empty rows and series when there are no failures", () => {
		expect(errorReasonPlot([], [b1, b2])).toEqual({ rows: [], series: [] })
	})
})
