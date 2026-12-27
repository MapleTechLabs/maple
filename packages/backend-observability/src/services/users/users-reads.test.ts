import { describe, expect, it } from "vitest"
import { Array as Arr } from "effect"
import {
	activeHours,
	devicesOf,
	eventDetail,
	issueItem,
	mcpScopeOf,
	mcpServersInScope,
	mergeActivity,
	mergeCalendarDays,
	mergeServices,
	mergeTraits,
	rawWindow,
	requestTitle,
	resolveUsersScope,
	severityOf,
	signalsOf,
	nextStretch,
	timelineFloor,
} from "./users-reads"

const rows = [
	{ service: "web", namespace: "storefront" },
	{ service: "api", namespace: "platform" },
	{ service: "web", namespace: "checkout" },
]

it("resolveUsersScope", () => {
	// scopes to every service that emitted under a picked namespace
	const scope = resolveUsersScope(["checkout", "platform"], rows, ["mcp"])
	expect.soft(scope.services).toEqual(["api", "web"])
	expect.soft(scope.mcpServices).toEqual(["mcp"])

	// labels a service with its busiest namespace
	expect.soft(resolveUsersScope([], rows, []).serviceNamespaces).toEqual([
		["web", "storefront"],
		["api", "platform"],
	])

	// resolves no services for a namespace nothing emitted under
	expect.soft(resolveUsersScope(["nowhere"], rows, []).services).toEqual([])
})

describe("signalsOf", () => {
	it("lists the sources that saw the user", () => {
		expect(signalsOf({ sessions: 2, events: 0, mcpSpans: 5 })).toEqual(["replay", "mcp"])
		expect(signalsOf({ sessions: 0, events: 1, mcpSpans: 0 })).toEqual(["events"])
		expect(signalsOf({ sessions: 0, events: 0, mcpSpans: 3, spans: 3, logLines: 0 })).toEqual(["mcp"])
		expect(signalsOf({ sessions: 0, events: 0, mcpSpans: 0, spans: 4, logLines: 2 })).toEqual([
			"traces",
			"logs",
		])
	})
})

describe("mcpServersInScope", () => {
	const scope = resolveUsersScope([], rows, ["api", "mcp"])

	it("reads every MCP server when unscoped and keeps the MCP servers that emitted under the picked namespace", () => {
		expect.soft(mcpServersInScope(scope)).toEqual(["api", "mcp"])

		expect.soft(mcpServersInScope(resolveUsersScope(["platform"], rows, ["api", "mcp"]))).toEqual(["api"])
	})
})

describe("eventDetail", () => {
	it("prefers the page, else names the first properties", () => {
		expect(eventDetail("/checkout", ["plan"], ["pro"])).toBe("/checkout")
		expect(eventDetail("", ["a", "b", "c", "d"], ["1", "2", "3", "4"])).toBe("a=1, b=2, c=3")
	})
})

describe("mergeActivity", () => {
	const session = {
		sessionId: "s1",
		service: "web",
		startedMs: 1_000,
		durationMs: 60_000,
		pages: 3,
		errors: 1,
		entryPath: "/pricing",
		device: "Chrome · macOS",
		browser: "Chrome",
		os: "macOS",
		country: "DE",
		clicks: 4,
		isRecorded: true,
		status: "ended",
		lastActivityMs: 61_000,
	}
	const event = {
		atMs: 3_000,
		name: "plan_upgraded",
		source: "server",
		service: "api",
		detail: "plan=pro",
		pagePath: "",
		host: "",
		properties: [{ key: "plan", value: "pro" }],
		sessionId: "",
		isRecorded: true,
		traceId: "",
	}
	const mcpSession = {
		service: "maple-ai",
		sessionId: "user:2000:Q2xhdWRl:dXNlcg",
		source: "user" as const,
		client: "Claude Code",
		kind: "agent" as const,
		requests: 9,
		calls: 1,
		errors: 0,
		tools: 1,
		firstSeenMs: 2_000,
		lastSeenMs: 9_000,
	}

	it("links sessions and MCP sessions to their pages and marks failures", () => {
		const [eventItem, mcpItem, sessionItem] = mergeActivity({
			sessions: [session],
			events: [event],
			mcpSessions: [mcpSession],
		})
		expect.soft(eventItem?.sessionId).toBeNull()
		expect.soft(mcpItem).toMatchObject({
			sessionId: mcpSession.sessionId,
			service: "maple-ai",
			title: "1 tool call from Claude Code",
			tone: "neutral",
		})
		expect
			.soft(sessionItem)
			.toMatchObject({ sessionId: "s1", title: "Session on /pricing", tone: "crit" })

		// an event of a session without a recording opens its trace, and its session when it has none
		const unrecorded = (traceId: string) =>
			mergeActivity({
				sessions: [],
				events: [{ ...event, sessionId: "s9", isRecorded: false, traceId }],
				mcpSessions: [],
			})[0]
		expect.soft(unrecorded("t9")).toMatchObject({ sessionId: null, traceId: "t9" })
		expect.soft(unrecorded("")).toMatchObject({ sessionId: "s9", traceId: null })

		// names an MCP session with no tool calls as a connection
		const [item] = mergeActivity({
			sessions: [],
			events: [],
			mcpSessions: [{ ...mcpSession, calls: 0, tools: 0, errors: 0 }],
		})
		expect
			.soft(item)
			.toMatchObject({ title: "Claude Code connected", detail: "maple-ai · no tool calls" })

		// adds failed and slow requests and warnings, each opening its trace
		const trace = (atMs: number, status: string, durationMs: number) => ({
			traceId: `t${atMs}`,
			spanId: "s",
			atMs,
			spanName: "POST /checkout",
			service: "api",
			durationMs,
			status,
			isRoot: true,
			spanKind: "Server",
			attributes: {},
		})
		const items = mergeActivity({
			sessions: [],
			events: [],
			mcpSessions: [],
			traces: [trace(5_000, "Error", 120), trace(4_000, "Ok", 2_400)],
			logs: [
				{
					atMs: 6_000,
					severity: "WARN",
					service: "api",
					body: "card declined",
					traceId: "",
					spanId: "",
				},
			],
		})
		expect.soft(Arr.map(items, (item) => [item.kind, item.tone, item.traceId])).toEqual([
			["log", "warn", null],
			["request", "crit", "t5000"],
			["request", "warn", "t4000"],
		])
		expect.soft(items[1]?.detail).toBe("Failed · 120 ms · api")

		// names a request by its route or URL when the span carries only the method
		const named = (attributes: Readonly<Record<string, string>>) =>
			requestTitle({ ...trace(1, "Error", 1), spanName: "HTTP GET", attributes })
		expect.soft(named({ "http.method": "get", "http.route": "/orders/:id" })).toBe("GET /orders/:id")
		expect
			.soft(named({ "http.request.method": "GET", "url.full": "https://api.example.com/v1/me?q=1" }))
			.toBe("GET api.example.com/v1/me")
		// Never the query or credentials, whichever attribute carries them.
		expect.soft(named({ "http.method": "GET", "http.target": "/v1/me?token=secret" })).toBe("GET /v1/me")
		expect
			.soft(named({ "http.method": "GET", "http.url": "https://ada:secret@api.example.com/v1/me#a" }))
			.toBe("GET api.example.com/v1/me")
		expect.soft(named({})).toBe("HTTP GET")
	})
})

describe("timelineFloor", () => {
	const rows = (...times: ReadonlyArray<number>) => Arr.map(times, (atMs) => ({ atMs }))

	it("stops at the newest of the full sources' last rows, and at the merge's own cap", () => {
		// Nothing filled its limit: the timeline is complete.
		expect.soft(timelineFloor(rows(9, 5), 2, [{ rows: rows(9, 5), limit: 3 }])).toBeNull()
		// Events may hold more rows under 6, so sessions older than 6 wait for the next read.
		expect
			.soft(
				timelineFloor(rows(9, 8, 6, 2), 4, [
					{ rows: rows(9, 2), limit: 5 },
					{ rows: rows(8, 6), limit: 2 },
				]),
			)
			.toBe(6)
		expect.soft(timelineFloor(rows(9, 8), 5, [{ rows: rows(9, 8, 7, 6, 5), limit: 9 }])).toBe(8)
		// A read bounded by requests may have older rows below where it stopped.
		expect.soft(timelineFloor(rows(9, 5), 2, [{ rows: rows(9, 5), limit: 3 }], 7)).toBe(7)
	})
})

it("nextStretch reads the floor's second again, and steps past one that fills a source alone", () => {
	const end = Date.UTC(2026, 10, 4, 12)
	const start = Date.UTC(2026, 10, 4, 9)
	expect.soft(nextStretch(end - 5_400, start, end)).toBe(end - 5_000)
	// Every row read sits in the stretch's last second: asking for it again would never move.
	expect.soft(nextStretch(end, start, end)).toBe(end - 1_000)
	expect.soft(nextStretch(end - 300, start, end)).toBe(end - 1_000)
	expect.soft(nextStretch(start, start, start)).toBeNull()
})

describe("mergeServices", () => {
	it("sums each service's signals per namespace, busiest first, keeping one with only child spans", () => {
		expect(
			mergeServices([
				{ service: "web", namespace: "storefront", signals: 4 },
				{ service: "api", namespace: "platform", signals: 9 },
				{ service: "web", namespace: "storefront", signals: 6 },
				{ service: "web", namespace: "checkout", signals: 1 },
				{ service: "worker", namespace: "fulfillment", signals: 0 },
			]),
		).toEqual([
			{ service: "web", namespace: "storefront", signals: 10 },
			{ service: "api", namespace: "platform", signals: 9 },
			{ service: "web", namespace: "checkout", signals: 1 },
			{ service: "worker", namespace: "fulfillment", signals: 0 },
		])
	})
})

it("devicesOf splits a session's browser and system, the most used first", () => {
	expect(devicesOf(["\n", "Chrome\nmacOS", "Safari\n"], [9, 2, 3])).toEqual([
		{ browser: "Safari", os: "", sessions: 3 },
		{ browser: "Chrome", os: "macOS", sessions: 2 },
	])
})

describe("rawWindow", () => {
	const window = { startTime: "2026-11-01 00:00:00", endTime: "2026-11-02 12:30:00" }
	const hour = (at: string, rows: number, serviceName = "api", requests = rows) => ({
		serviceName,
		atMs: Date.parse(`${at}:00Z`),
		rows,
		requests,
	})

	it("opens only the hours that hold rows, joining neighbours into one stretch", () => {
		const active = [
			hour("2026-11-01 02:00", 1),
			hour("2026-11-01 03:00", 1, "worker"),
			hour("2026-11-01 05:00", 0),
			hour("2026-11-01 09:00", 1),
		]
		expect(rawWindow(active, window)).toEqual({
			serviceNames: ["api", "worker"],
			startTime: "2026-11-01 02:00:00",
			endTime: "2026-11-01 10:00:00",
			stretches: [
				["2026-11-01 02:00:00", "2026-11-01 04:00:00"],
				["2026-11-01 09:00:00", "2026-11-01 10:00:00"],
			],
			stopped: null,
		})
		// No hour holds one: nothing to read. One stretch needs no ranges of its own.
		expect(rawWindow([hour("2026-11-01 05:00", 0)], window)).toBeNull()
		expect(rawWindow([hour("2026-11-01 02:00", 1)], window)?.stretches).toEqual([])
	})

	it("stops at the newest hours that fill the page, not counting one the window cuts", () => {
		const active = [
			hour("2026-11-02 12:00", 500),
			hour("2026-11-02 11:00", 60),
			hour("2026-11-02 10:00", 60),
			hour("2026-11-02 09:00", 60),
		]
		const read = rawWindow(active, window, { rows: 101 })
		expect(read?.startTime).toBe("2026-11-02 10:00:00")
		expect(read?.endTime).toBe("2026-11-02 12:30:00")
		expect(read?.stopped).toEqual({ atMs: Date.UTC(2026, 10, 2, 10), by: "rows" })
	})

	it("stops at the scan bound, always reading one hour", () => {
		const active = [hour("2026-11-02 11:00", 1, "api", 9_000), hour("2026-11-02 10:00", 1, "api", 9_000)]
		const read = rawWindow(active, window, { rows: 50, requests: 5_000 })
		expect(read?.startTime).toBe("2026-11-02 11:00:00")
		expect(read?.stopped).toEqual({ atMs: Date.UTC(2026, 10, 2, 11), by: "requests" })
	})

	it("joins the closest stretches when a sparse user has too many", () => {
		const start = Date.UTC(2026, 10, 1)
		const active = Arr.makeBy(300, (i) => ({
			serviceName: "api",
			atMs: start + i * 2 * 3_600_000,
			rows: 1,
			requests: 1,
		}))
		const read = rawWindow(active, { startTime: "2026-11-01 00:00:00", endTime: "2026-12-01 00:00:00" })
		expect(read?.stretches.length).toBeLessThanOrEqual(40)
		expect(read?.startTime).toBe("2026-11-01 00:00:00")
	})
})

it("activeHours takes each hour's rows from the slices' parallel arrays", () => {
	const slices = [
		{
			serviceName: "api",
			serviceNamespace: "",
			spanCount: 9,
			requestCount: 7,
			logCount: 0,
			hours: [3_600, 7_200],
			hourRequests: [3, 4],
			hourFailedRequests: [0, 2],
			hourSlowestMs: [10, 20],
			hourLogs: [0, 0],
			hourWarnLogs: [0, 0],
		},
	]
	expect(activeHours(slices, (hour) => hour.failed)).toEqual([
		{ serviceName: "api", atMs: 3_600_000, rows: 0, requests: 3 },
		{ serviceName: "api", atMs: 7_200_000, rows: 2, requests: 4 },
	])
	// An MCP read keeps only the servers the user's spans reached.
	const scope = { namespaces: [], services: [], serviceNamespaces: [], mcpServices: ["api", "docs-mcp"] }
	expect(mcpScopeOf(scope, slices).mcpServices).toEqual(["api"])
})

describe("severityOf", () => {
	it("keeps the SDK's text, else names the OTel level of the number", () => {
		expect(severityOf("Warning", 13)).toBe("Warning")
		expect(severityOf("", 13)).toBe("WARN")
		expect(severityOf("", 17)).toBe("ERROR")
		expect(severityOf("", 24)).toBe("FATAL")
		expect(severityOf("", 0)).toBe("UNSPECIFIED")
	})
})

describe("issueItem", () => {
	const issue = {
		issueId: null,
		fingerprintHash: "123",
		type: "",
		message: "",
		service: "api",
		hits: 2,
		firstSeenMs: 0,
		lastSeenMs: 1,
		status: null,
	}

	it("titles a timeline error by its type, else its message, else as the Errors tab does", () => {
		expect(issueItem({ ...issue, type: "TypeError", message: "x is undefined" }).title).toBe("TypeError")
		expect(issueItem({ ...issue, message: "upstream timed out" }).title).toBe("upstream timed out")
		expect(issueItem(issue).title).toBe("Unknown Error")
	})
})

describe("mergeCalendarDays", () => {
	const activity = (day: string, requestCount: number) => ({
		day,
		requestCount,
		failedRequestCount: 1,
		errorLogCount: 2,
		sessionCount: 3,
	})

	it("puts a day's events beside its requests, keeps event-only days, and sorts oldest first", () => {
		const days = mergeCalendarDays(
			[activity("2026-11-03", 40), activity("2026-11-01", 10)],
			[
				{ day: "2026-11-03", events: 7 },
				{ day: "2026-11-02", events: 4 },
			],
		)
		expect(days).toEqual([
			{ day: "2026-11-01", requests: 10, failedRequests: 1, errorLogs: 2, sessions: 3, events: 0 },
			{ day: "2026-11-02", requests: 0, failedRequests: 0, errorLogs: 0, sessions: 0, events: 4 },
			{ day: "2026-11-03", requests: 40, failedRequests: 1, errorLogs: 2, sessions: 3, events: 7 },
		])
	})
})

describe("mergeTraits", () => {
	const SESSION_AT = 1_000
	const state = (key: string, value: string, writtenAtMs: number, cleared = false) => ({
		key,
		value,
		cleared,
		writtenAtMs,
	})

	it("drops a key cleared after the session, and keeps one the session set again after the unset", () => {
		expect(
			mergeTraits({ traits: [{ key: "trial_ends", value: "2026-12-01" }], atMs: SESSION_AT }, [
				state("trial_ends", "", 2_000, true),
			]),
		).toEqual([])
		expect(
			mergeTraits({ traits: [{ key: "trial_ends", value: "2026-12-01" }], atMs: SESSION_AT }, [
				state("trial_ends", "", 500, true),
			]),
		).toEqual([{ key: "trial_ends", value: "2026-12-01" }])
	})
})
