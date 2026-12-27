import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { fromString } from "@/route/url"
import { describe, expect, it } from "vitest"
import { AppRoute, urlToAppRoute } from "../../route"
import {
	activeNamespace,
	activityHref,
	calendarWindow,
	detailInputs,
	issueHref,
	mcpSessionHref,
	operationTracesHref,
	toUserDetail,
	userDetailHref,
	userReads,
} from "./detail-search"
import { fixtureUser } from "./fixture-api"
import { USER_DETAIL } from "./fixture-week"
import { groupStatsOf } from "./UserDetailPage"

const parse = (path: string) => urlToAppRoute(Option.getOrThrow(fromString(`http://maple.test${path}`)))

const window = { startTime: "2026-11-01 00:00:00", endTime: "2026-11-02 00:00:00" }
const resolved = { window, nowMs: Date.UTC(2026, 10, 22, 13, 30) }

describe("the user page URL", () => {
	it("round-trips an id that needs encoding, the tab and the namespace", () => {
		const href = userDetailHref("user/42 ada", { tab: "mcp", namespace: "storefront" })
		expect(href).toBe("/users/user/42%20ada?tab=mcp&namespace=storefront")
		expect(parse(href)).toEqual(
			AppRoute.UserDetail({ userId: "user/42 ada", search: { tab: "mcp", namespace: "storefront" } }),
		)
	})
})

it("opens a user's session and issue over the week the page shows by default", () => {
	const issue = "00000000-0000-4000-8000-000000000001"
	expect(mcpSessionHref("docs-mcp", "s1", {})).toContain("timePreset=1w")
	expect(issueHref(issue, {})).toContain("timePreset=1w")
	expect(issueHref(issue, { startTime: window.startTime, endTime: window.endTime })).not.toContain(
		"timePreset",
	)
})

describe("the user's reads", () => {
	const reads = (
		search: Parameters<typeof userReads>[1],
		pin: string | null = null,
		groupId: string | null = null,
	) => userReads("user/42 ada", search, resolved, "org_test", pin, groupId)

	it("scopes every read to the org pin over the page's pick", () => {
		expect
			.soft(detailInputs("u1", { namespace: "checkout" }, window, null).namespaces)
			.toEqual(["checkout"])
		expect
			.soft(detailInputs("u1", { namespace: "checkout" }, window, "storefront").namespaces)
			.toEqual(["storefront"])
		expect.soft(detailInputs("u1", {}, window, null).namespaces).toEqual([])

		// reads the user's requests only on the Traces tab, and logs only on Logs
		expect.soft(reads({}).traces).toBeUndefined()
		expect.soft(reads({}).logs).toBeUndefined()
		expect.soft(reads({ tab: "traces" }).traces).toEqual(reads({}).overview)
		expect.soft(reads({ tab: "traces" }).logs).toBeUndefined()
		expect.soft(reads({ tab: "logs" }).logs).toEqual(reads({}).overview)

		// reads a new scope's overview and calendar when the namespace changes
		const scoped = reads({ namespace: "checkout" })
		expect.soft(scoped.overview).not.toEqual(reads({}).overview)
		expect.soft(scoped.calendar).not.toEqual(reads({}).calendar)

		// reads the user's group once the overview names it, org-wide under the pin
		expect.soft(reads({ namespace: "checkout" }, "storefront", "grp_acme").groupStats).toEqual({
			orgId: "org_test",
			groupId: "grp_acme",
			...window,
			namespaces: ["storefront"],
		})
		expect.soft(reads({ namespace: "checkout" }, null, "grp_acme").groupStats?.namespaces).toEqual([])
	})
})

const GROUP = {
	groupId: "grp_acme",
	groupName: "Acme Inc.",
	users: 3,
	activeToday: 1,
	withErrors: 1,
	withReplay: 2,
	sessions: 6,
	errors: 1,
	requests: 40,
	firstSeenMs: 0,
	lastSeenMs: 0,
}

describe("the group card", () => {
	it("shows another group's numbers as loading, never under this group's name", () => {
		const landed = AsyncResult.success({ group: GROUP })
		expect(groupStatsOf(landed, "grp_acme")).toMatchObject({ users: 3 })
		expect(groupStatsOf(landed, "grp_globex")).toBe("loading")
		expect(groupStatsOf(landed, null)).toBeNull()
	})
})

describe("activity links", () => {
	const item = {
		atMs: 0,
		service: "docs-mcp",
		title: "",
		detail: "",
		tone: "neutral" as const,
		traceId: null,
		issueId: null,
	}

	it("opens the replay an event was sent in, at that moment", () => {
		const atMs = Date.UTC(2026, 10, 1, 9, 30)
		expect(
			activityHref({ ...item, atMs, kind: "event", sessionId: "s1", traceId: "a1b2" }, {}),
		).toContain("/replays/s1?at=2026-11-01")
	})

	it("opens the trace of an event whose session was not recorded", () => {
		expect(activityHref({ ...item, kind: "event", sessionId: null, traceId: "a1b2" }, {})).toBe(
			"/traces/a1b2",
		)
	})

	it("opens the trace of a failed request or a log line", () => {
		expect(activityHref({ ...item, kind: "request", sessionId: null, traceId: "a1b2" }, {})).toBe(
			"/traces/a1b2",
		)
		expect(activityHref({ ...item, kind: "log", sessionId: null, traceId: "c3d4" }, {})).toBe(
			"/traces/c3d4",
		)
	})
})

describe("the namespace in effect", () => {
	it("reads an empty ?namespace= as none, and lets the org pin win", () => {
		expect(activeNamespace({ namespace: "" }, null)).toBeNull()
		expect(activeNamespace({ namespace: "storefront" }, null)).toBe("storefront")
		expect(activeNamespace({ namespace: "storefront" }, "payments")).toBe("payments")
	})
})

const OPERATION = { service: "maple-ai", spanName: "POST /mcp", method: "POST", host: "", route: "/mcp" }
const USER_FILTER = { key: "user.id", value: "usr_42", or: [{ key: "enduser.id", value: "usr_42" }] }

describe("operationTracesHref", () => {
	it("opens only the hours a machine user's endpoints were totalled over", () => {
		const { profile, activity } = fixtureUser(USER_DETAIL)
		const stats = { requests: 9, errors: 0, p50Ms: 1, p95Ms: 2, lastSeenMs: 0 }
		const detail = toUserDetail(
			profile,
			activity,
			{},
			{
				window,
				operations: [{ ...OPERATION, ...stats }],
				operationsSinceMs: Date.UTC(2026, 10, 1, 20),
			},
		)
		expect(parse(detail.operations[0]?.href ?? "")).toMatchObject({
			search: { startTime: "2026-11-01 20:00:00", endTime: window.endTime },
		})
	})

	it("keeps the namespace picked on the page, and the URL window until one resolves", () => {
		const href = operationTracesHref("usr_42", OPERATION, { namespace: "core", timePreset: "7d" }, null)
		expect(parse(href)).toMatchObject({
			_tag: "Traces",
			search: {
				namespaces: ["core"],
				timePreset: "7d",
				attributeFilters: expect.arrayContaining([USER_FILTER]),
			},
		})
	})

	it("matches an endpoint by its method and every part of its path, whatever its spans are named", () => {
		const outgoing = {
			service: "web",
			spanName: "GET /orders/:id/items",
			method: "GET",
			host: "api.example.com",
		}
		const href = operationTracesHref("usr_42", { ...outgoing, route: "/orders/:id/items" }, {}, window)
		const { search } = Schema.decodeUnknownSync(Schema.Struct({ search: Schema.Any }))(parse(href))
		expect(search.spanNames).toBeUndefined()
		const part = (path: string) => ({
			key: "http.route",
			value: "/orders/:id/items",
			or: expect.arrayContaining([
				{ key: "url.path", value: path, matchMode: "contains" },
				{ key: "url.full", value: path, matchMode: "contains" },
			]),
		})
		expect(search.attributeFilters).toEqual([
			USER_FILTER,
			{ key: "http.request.method", value: "GET", or: [{ key: "http.method", value: "GET" }] },
			{
				key: "server.address",
				value: "api.example.com",
				or: expect.arrayContaining([
					{ key: "url.full", value: "//api.example.com/", matchMode: "contains" },
					{ key: "url.full", value: "//api.example.com:", matchMode: "contains" },
				]),
			},
			part("/orders/"),
			// Tells /orders/42/items from /orders/42/refunds.
			part("/items"),
		])
	})

	it("matches a path without ids whole, so /cart leaves out /cart/items", () => {
		const href = operationTracesHref(
			"usr_42",
			{ ...OPERATION, spanName: "GET /cart", method: "GET", route: "/cart" },
			{},
			window,
		)
		const { search } = Schema.decodeUnknownSync(Schema.Struct({ search: Schema.Any }))(parse(href))
		expect(search.attributeFilters[2]).toMatchObject({
			key: "http.route",
			value: "/cart",
			or: expect.arrayContaining([{ key: "url.path", value: "/cart" }]),
		})
	})
})

it("reads the calendar to the end of the current hour, over 365 days", () => {
	expect(calendarWindow(Date.UTC(2026, 10, 22, 23, 30))).toEqual({
		startTime: "2025-11-23 00:00:00",
		endTime: "2026-11-23 00:00:00",
	})
})
