import { describe, expect, it } from "vitest"
import { clientInfoUnit, coverageRows, failureKinds, sessionsScreen } from "./data"
import { Array as Arr, Option } from "effect"

const coverage = {
	toolCalls: 100,
	withToolName: 100,
	withUserAgent: 90,
	toolErrors: 4,
	errorsWithMessage: 0,
	withSession: 0,
	withUser: 40,
	withCallerTrace: 1,
	protocolVersion: "2025-06-18",
	transport: "tcp",
}

describe("coverageRows", () => {
	const row = (label: string) =>
		Option.getOrUndefined(Arr.findFirst(coverageRows(coverage), (entry) => entry.label === label))

	it("marks an attribute present only when every call carries it", () => {
		expect(row("Method and tool")?.isPresent).toBe(true)
		expect(row("Client per call")?.isPresent).toBe(false)
		expect(row("Client per call")?.detail).toContain("On 90 of 100 tool calls.")
	})

	it("counts the calls that joined a caller's trace", () => {
		expect(row("Caller's trace")).toMatchObject({
			isPresent: true,
			detail: "1 of 100 calls join an agent's trace.",
		})
	})

	it("builds sessions from users when the server issues no session id", () => {
		expect(row("Sessions")).toMatchObject({
			isPresent: false,
			detail: "Not sent: sessions are built from each user's calls instead.",
		})
		expect(row("Users")).toMatchObject({ isPresent: true, detail: "On 40 of 100 tool calls." })
	})

	it("points a server with neither a session id nor a user at user.id, which stateless MCP keeps", () => {
		const rows = coverageRows({ ...coverage, withUser: 0 })
		expect(
			Option.getOrUndefined(Arr.findFirst(rows, (entry) => entry.label === "Sessions"))?.detail,
		).toBe("Only older, stateful servers have one: send user.id above for sessions.")
		const labels = Arr.map(rows, (entry) => entry.label)
		expect(labels.indexOf("Users")).toBeLessThan(labels.indexOf("Sessions"))
	})

	it("says failures can't be grouped when no failed call carries a message", () => {
		expect(row("Why a tool failed")?.isPresent).toBe(false)
	})
})

describe("failureKinds", () => {
	it("splits tool errors, named error.type reasons, and JSON-RPC codes", () => {
		const rows = failureKinds([
			{ errorType: "tool_error", count: 7 },
			{ errorType: "rate_limited", count: 4 },
			{ errorType: "-32603", count: 2 },
		])
		expect(rows).toEqual([
			{
				label: "rate_limited",
				codes: ["error.type = rate_limited"],
				errorType: "rate_limited",
				detail: "Classified failure reason.",
				count: 4,
			},
			{
				label: "Tool errors",
				codes: ["error.type = tool_error"],
				errorType: "tool_error",
				detail: "The tool answered with isError: true.",
				count: 7,
			},
			{
				label: "JSON-RPC errors",
				codes: ["-32603"],
				errorType: "-32603",
				detail: "The server failed to answer the request.",
				count: 2,
			},
		])
	})

	it("carries errorTypes when multiple JSON-RPC error codes are present", () => {
		const rows = failureKinds([
			{ errorType: "-32603", count: 2 },
			{ errorType: "-32602", count: 1 },
		])
		const rpcRow = Option.getOrUndefined(
			Arr.findFirst(rows, (entry) => entry.label === "JSON-RPC errors"),
		)
		expect(rpcRow).toEqual({
			label: "JSON-RPC errors",
			codes: ["-32603", "-32602"],
			errorTypes: ["-32603", "-32602"],
			detail: "The server failed to answer the request.",
			count: 3,
		})
	})
})

describe("clientInfoUnit", () => {
	it("counts handshakes only while every clientInfo came on initialize", () => {
		expect(clientInfoUnit([{ count: 3, connects: 3 }])).toBe("connect")
	})

	it("counts requests once any clientInfo came on a later request", () => {
		expect(
			clientInfoUnit([
				{ count: 3, connects: 3 },
				{ count: 6, connects: 1 },
			]),
		).toBe("request")
	})
})

describe("sessionsScreen", () => {
	const screen = (sessions: number, toolCalls: number, withSession: number, withUser = 0) =>
		sessionsScreen({ totals: { sessions }, toolCalls, withSession, withUser })

	it("lists sessions whose requests were only initialize and tools/list", () => {
		expect(screen(2, 0, 0)).toBe("list")
	})

	it("is quiet when the window holds no session and no tool call", () => {
		expect(screen(0, 0, 0)).toBe("quiet")
	})

	it("asks for instrumentation when tool calls carry no session id", () => {
		expect(screen(0, 12, 0)).toBe("noSessions")
	})

	it("lists when calls name their user, though none carries a session id", () => {
		expect(screen(0, 12, 0, 3)).toBe("list")
	})

	it("lists an empty match when calls carry sessions the filters hide", () => {
		expect(screen(0, 12, 5)).toBe("list")
	})
})
