import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { completeRows, numberRepeats } from "../../queries/users"
import { USER_MCP_SESSIONS_LIMIT } from "@maple/domain/http"
import {
	foldEvents,
	foldTraces,
	isMcpListCut,
	titleAttributes,
	type UserEvent,
	type UserMcpSession,
	type UserTrace,
} from "./data"

const trace = (atMs: number, path: string, fields: Partial<UserTrace> = {}): UserTrace => ({
	traceId: `t${atMs}`,
	atMs,
	rootSpan: "GET",
	service: "api",
	durationMs: 10,
	status: "Ok",
	isError: false,
	spanKind: "Server",
	attributes: { "http.request.method": "GET", "url.path": path, "http.response.status_code": "200" },
	href: "",
	...fields,
})

const event = (atMs: number, fields: Partial<UserEvent> = {}): UserEvent => ({
	atMs,
	name: "$pageview",
	service: "web",
	source: "browser",
	pagePath: "/pricing",
	host: "",
	properties: [{ key: "ref", value: "mail" }],
	sessionId: "s1",
	opens: null,
	href: null,
	...fields,
})

it("folds a polling loop into one row that opens its slowest request", () => {
	const runs = foldTraces([trace(4, "/cart"), trace(3, "/cart", { durationMs: 90 }), trace(2, "/orders")])
	expect(Arr.map(runs, (run) => [run.count, run.newest.atMs, run.slowest.atMs])).toEqual([
		[2, 4, 3],
		[1, 2, 2],
	])
})

it("keeps a failed repeat apart from the ones that worked", () => {
	expect(foldTraces([trace(2, "/cart"), trace(1, "/cart", { isError: true })])).toHaveLength(2)
})

it("folds events only when they say the same thing", () => {
	const runs = foldEvents([
		event(4),
		event(3),
		event(2, { properties: [{ key: "ref", value: "ad" }] }),
		event(1, { pagePath: "/docs" }),
	])
	expect(Arr.map(runs, (run) => run.count)).toEqual([2, 1, 1])
	const traced = (traceId: string) =>
		event(1, { sessionId: "", opens: "trace", href: `/traces/${traceId}` })
	expect(foldEvents([traced("a"), traced("a"), traced("b")])).toHaveLength(2)
})

it("keeps identical lines apart, so a page never loses one", () => {
	const rows = [{ body: "a" }, { body: "a" }, { body: "b" }, { body: "a" }]
	expect(numberRepeats(rows, (row) => row.body)).toEqual([
		{ body: "a" },
		{ body: "a", repeat: 1 },
		{ body: "b" },
		{ body: "a", repeat: 2 },
	])
})

it("leaves the rows at the timeline's cut to the next stretch", () => {
	const rows = [{ atMs: Date.UTC(2026, 10, 4, 9, 0, 1) }, { atMs: Date.UTC(2026, 10, 4, 9) }]
	expect(completeRows(rows, "2026-11-04 09:00:00")).toEqual([rows[0]])
	expect(completeRows(rows, undefined)).toEqual(rows)
})

it("keeps back-to-back requests to one route on two hosts apart", () => {
	const called = (atMs: number, host: string) =>
		trace(atMs, "/checkout", {
			spanKind: "Client",
			attributes: {
				"http.request.method": "GET",
				"http.route": "/checkout",
				"url.full": `https://${host}/checkout`,
			},
		})
	expect(foldTraces([called(2, "a.example"), called(1, "b.example")])).toHaveLength(2)
	expect(foldTraces([called(2, "a.example"), called(1, "a.example")])).toHaveLength(1)
	const named = (atMs: number, host: string) =>
		trace(atMs, "/checkout", {
			spanKind: "Client",
			rootSpan: `GET https://${host}/checkout`,
			attributes: { "http.request.method": "GET", "http.route": "/checkout" },
		})
	expect(foldTraces([named(2, "a.example"), named(1, "b.example")])).toHaveLength(2)
})

it("keeps events on two hosts apart", () => {
	expect(foldEvents([event(2, { host: "a.example" }), event(1, { host: "b.example" })])).toHaveLength(2)
})

it("titles a request without its target's query, and folds repeats that differ only there", () => {
	const target = (atMs: number, query: string) =>
		trace(atMs, "", {
			attributes: { "http.request.method": "GET", "http.target": `/checkout${query}` },
		})
	expect(titleAttributes(target(1, "?token=demo#pay").attributes)["http.target"]).toBe("/checkout")
	expect(foldTraces([target(2, "?token=a"), target(1, "?token=b")])).toHaveLength(1)
})

it("calls the MCP sessions cut once the read is full", () => {
	const session: UserMcpSession = {
		service: "docs-mcp",
		sessionId: "m1",
		client: "Claude",
		kind: "agent",
		calls: 1,
		errors: 0,
		tools: 1,
		firstSeenMs: 0,
		lastSeenMs: 1,
		href: "",
	}
	const listOf = (count: number) => ({ mcpSessions: Arr.makeBy(count, () => session) })
	expect(isMcpListCut(listOf(USER_MCP_SESSIONS_LIMIT - 1))).toBe(false)
	expect(isMcpListCut(listOf(USER_MCP_SESSIONS_LIMIT))).toBe(true)
})
