import { DateTime, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	agentSessionsOf,
	clientItems,
	parseUserSessionKey,
	quietClientsFor,
	stitchUserSessions,
	userSessionKey,
} from "./mcp-reads"

const seen = (client: string, kind: string, connects: number, sources: number, calls = 0) => ({
	client,
	kind,
	calls,
	errors: 0,
	connects,
	sources,
	lastSeen: DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 12, 0)),
})

const reach = [
	seen("Claude Code", "agent", 620, 25, 242),
	seen("curl", "script", 0, 3, 2283),
	seen("executor", "internal", 45, 1),
]
const calls = [
	{ client: "curl", kind: "script", calls: 2283, errors: 8, p50: 110_000_000, p95: 420_000_000 },
	{ client: "Claude Code", kind: "agent", calls: 242, errors: 12, p50: 180_000_000, p95: 950_000_000 },
]

describe("clientItems", () => {
	it("lists a client that connected without calling a tool after the callers, once", () => {
		const items = clientItems(calls, reach, reach)
		expect(Arr.map(items, (item) => [item.name, item.calls])).toEqual([
			["curl", 2283],
			["Claude Code", 242],
			["executor", 0],
		])
		expect(items[2]).toMatchObject({ kind: "internal", connects: 45, errors: 0 })
	})

	it("reads an unrecognised kind as unknown and a client without reach as unseen", () => {
		expect(clientItems([{ client: "mystery", kind: "robot", calls: 1, errors: 0 }])[0]).toMatchObject({
			kind: "unknown",
			connects: 0,
			sources: 0,
			lastSeenMs: 0,
		})
	})
})

describe("quietClientsFor", () => {
	const names = (rows: ReadonlyArray<{ client: string }>) => Arr.map(rows, (row) => row.client)

	it("narrows to the selected client and kind", () => {
		expect(names(quietClientsFor(reach, { kind: "internal" }))).toEqual(["executor"])
		expect(names(quietClientsFor(reach, { client: "curl" }))).toEqual(["curl"])
	})
})

describe("agentSessionsOf", () => {
	const agentTrace = Str.repeat(32)("a")
	const httpTrace = Str.repeat(32)("b")
	const filed = [{ traceId: agentTrace, sessionId: "claude-session-1" }]

	it("files a call parented by `params._meta` under its own trace's session", () => {
		expect(agentSessionsOf([{ traceId: agentTrace, linkTraceId: httpTrace }], filed)).toEqual([
			"claude-session-1",
		])
	})

	it("falls back to the linked trace on a server that only links the caller", () => {
		expect(agentSessionsOf([{ traceId: httpTrace, linkTraceId: agentTrace }], filed)).toEqual([
			"claude-session-1",
		])
	})

	it("leaves a call whose caller propagated no agent trace unlinked", () => {
		expect(agentSessionsOf([{ traceId: httpTrace, linkTraceId: "" }], filed)).toEqual([null])
	})
})

describe("stitchUserSessions", () => {
	const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 2, 9, 0) + minute * 60_000)
	const minute = (
		user: string,
		client: string,
		m: number,
		extra: Partial<{ errors: number; tools: ReadonlyArray<string | null> }> = {},
	) => ({
		user,
		client,
		kind: "agent",
		userName: user === "u1" ? "Ada" : "",
		requests: 2,
		calls: 1,
		errors: extra.errors ?? 0,
		tools: extra.tools ?? ["run_sql"],
		firstSeen: at(m),
		lastSeen: DateTime.makeUnsafe(Date.UTC(2026, 10, 2, 9, 0) + m * 60_000 + 30_000),
	})

	it("never joins two users or one user's two clients, whatever order the rows arrive in", () => {
		const sessions = stitchUserSessions([
			minute("u2", "Cursor", 1),
			minute("u1", "Cursor", 1),
			minute("u1", "Claude Code", 2),
			minute("u1", "Claude Code", 0),
		])
		expect(Arr.map(sessions, (s) => `${s.user} ${s.client}`)).toEqual([
			"u1 Claude Code",
			"u1 Cursor",
			"u2 Cursor",
		])
		expect(sessions[2]?.userName).toBeNull()
	})
})

describe("parseUserSessionKey", () => {
	it("reads an issued session id as no user session", () => {
		expect(parseUserSessionKey("3f6c1d2a-8b4e-4f7a-9c21-5d0e7b9a4c11")).toBeUndefined()
	})

	it("refuses a key whose start, client or user is missing or malformed", () => {
		expect(parseUserSessionKey("user:abc:Cursor:u1")).toBeUndefined()
		expect(parseUserSessionKey("user:1700000000000::u1")).toBeUndefined()
		expect(parseUserSessionKey(`user:${Str.repeat(20)("9")}:QQ:QQ`)).toBeUndefined()
		expect(parseUserSessionKey("user:1700000000000:Cursor:")).toBeUndefined()
		expect(parseUserSessionKey("user:1700000000000:%E0%A4%A:u1")).toBeUndefined()
	})

	it("round-trips ids with separators, slashes and non-ASCII, keeping them out of the key", () => {
		const user = "https://issuer.example/users/42:ü%2F"
		const key = userSessionKey(1, "a:b", user)
		expect(key).not.toMatch(/[/%]/)
		expect(parseUserSessionKey(key)).toEqual({ startMs: 1, client: "a:b", user })
	})
})
