// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ErrorIssueId } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { fromString } from "@/route/url"
import { describe, expect, it } from "vitest"
import { AppRoute, urlToAppRoute } from "../../../route"
import {
	activeNamespace,
	activityHref,
	calendarWindow,
	detailInputs,
	operationTracesHref,
	tabOf,
	userDetailHref,
	userReads,
} from "./detail-search"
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

	it("leaves the default Activity tab out of the URL", () => {
		expect(userDetailHref("u1", { tab: "activity" })).toBe("/users/u1")
		expect(tabOf({})).toBe("activity")
	})

	it("is not the directory's route", () => {
		expect(parse("/users")._tag).toBe("Users")
	})
})

describe("the user's reads", () => {
	const reads = (
		search: Parameters<typeof userReads>[1],
		pin: string | null = null,
		groupId: string | null = null,
	) => userReads("user/42 ada", search, resolved, "org_test", pin, groupId)

	it("scopes every read to the org pin over the page's pick", () => {
		expect(detailInputs("u1", { namespace: "checkout" }, window, null).namespaces).toEqual(["checkout"])
		expect(detailInputs("u1", { namespace: "checkout" }, window, "storefront").namespaces).toEqual([
			"storefront",
		])
		expect(detailInputs("u1", {}, window, null).namespaces).toEqual([])
	})

	it("reads the user's requests only on the Traces tab, and logs only on Logs", () => {
		expect(reads({}).traces).toBeUndefined()
		expect(reads({}).logs).toBeUndefined()
		expect(reads({ tab: "traces" }).traces).toEqual(reads({}).overview)
		expect(reads({ tab: "traces" }).logs).toBeUndefined()
		expect(reads({ tab: "logs" }).logs).toEqual(reads({}).overview)
	})

	it("reads the issues with the overview: the Errors tab adds no read", () => {
		const errors = reads({ tab: "errors" })
		expect([errors.traces, errors.logs, errors.calendar]).toEqual([undefined, undefined, undefined])
	})

	it("reads the calendar only on the Activity tab, over the last year whatever the range", () => {
		expect(reads({ tab: "traces" }).calendar).toBeUndefined()
		const calendar = reads({}).calendar
		expect(calendar).toMatchObject({ startTime: "2025-11-23 00:00:00", endTime: "2026-11-22 13:00:00" })
		const ranged = userReads(
			"user/42 ada",
			{},
			{
				window: { startTime: "2026-11-20 00:00:00", endTime: "2026-11-22 00:00:00" },
				nowMs: resolved.nowMs,
			},
			"org_test",
			null,
			null,
		)
		expect(ranged.calendar).toEqual(calendar)
		expect(ranged.overview).not.toEqual(reads({}).overview)
	})

	it("asks for the last 365 UTC days up to the current hour", () => {
		expect(calendarWindow(Date.UTC(2026, 10, 22, 13, 30))).toEqual({
			startTime: "2025-11-23 00:00:00",
			endTime: "2026-11-22 13:00:00",
		})
	})

	it("reads a new scope's overview and calendar when the namespace changes", () => {
		const scoped = reads({ namespace: "checkout" })
		expect(scoped.overview).not.toEqual(reads({}).overview)
		expect(scoped.calendar).not.toEqual(reads({}).calendar)
	})

	it("reads the user's group once the overview names it, org-wide under the pin", () => {
		expect(reads({ namespace: "checkout" }, "storefront", "grp_acme").groupStats).toEqual({
			orgId: "org_test",
			groupId: "grp_acme",
			...window,
			namespaces: ["storefront"],
		})
		expect(reads({ namespace: "checkout" }, null, "grp_acme").groupStats?.namespaces).toEqual([])
	})

	it("reads nothing for a user in no group", () => {
		expect(reads({}, "storefront", null).groupStats).toBeUndefined()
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

	it("loads until the read answers, and offers a retry when it fails", () => {
		expect(groupStatsOf(AsyncResult.initial(), "grp_acme")).toBe("loading")
		expect(groupStatsOf(AsyncResult.fail(toLoadFailure("boom")), "grp_acme")).toMatchObject({
			failure: toLoadFailure("boom"),
		})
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

	it("opens an MCP session on its own server's page over the user page's window", () => {
		expect(activityHref({ ...item, kind: "mcp", sessionId: "user:1:Q2w:dQ" }, { timePreset: "1w" })).toBe(
			"/mcp-servers/docs-mcp/sessions/user%3A1%3AQ2w%3AdQ?timePreset=1w",
		)
	})

	it("opens a replay session, and nothing for an event", () => {
		expect(activityHref({ ...item, kind: "session", sessionId: "s1" }, {})).toBe("/replays/s1")
		expect(activityHref({ ...item, kind: "event", sessionId: null }, {})).toBeNull()
	})

	it("opens the trace of a failed request or a log line", () => {
		expect(activityHref({ ...item, kind: "request", sessionId: null, traceId: "a1b2" }, {})).toBe(
			"/traces/a1b2",
		)
		expect(activityHref({ ...item, kind: "log", sessionId: null, traceId: "c3d4" }, {})).toBe(
			"/traces/c3d4",
		)
	})

	it("opens the issue an error row names, and nothing for a fingerprint not yet an issue", () => {
		const issueId = Schema.decodeSync(ErrorIssueId)("00000000-0000-4000-8000-000000000001")
		expect(activityHref({ ...item, kind: "error", sessionId: null, issueId }, {})).toBe(
			"/errors/issues/00000000-0000-4000-8000-000000000001",
		)
		expect(activityHref({ ...item, kind: "error", sessionId: null }, {})).toBeNull()
	})

	it("opens an issue over the user page's window", () => {
		const issueId = Schema.decodeSync(ErrorIssueId)("00000000-0000-4000-8000-000000000001")
		expect(
			activityHref({ ...item, kind: "error", sessionId: null, issueId }, { timePreset: "24h" }),
		).toBe("/errors/issues/00000000-0000-4000-8000-000000000001?timePreset=24h")
	})
})

describe("the namespace in effect", () => {
	it("reads an empty ?namespace= as none, and lets the org pin win", () => {
		expect(activeNamespace({ namespace: "" }, null)).toBeNull()
		expect(activeNamespace({ namespace: "storefront" }, null)).toBe("storefront")
		expect(activeNamespace({ namespace: "storefront" }, "payments")).toBe("payments")
	})
})

const OPERATION = { service: "maple-ai", spanName: "POST /mcp" }
const USER_FILTER = { key: "user.id", value: "usr_42", or: [{ key: "enduser.id", value: "usr_42" }] }

describe("operationTracesHref", () => {
	it("opens the span view of the operation and user over the page's resolved window", () => {
		const href = operationTracesHref(
			"usr_42",
			OPERATION,
			{},
			{ startTime: "2026-11-15 12:00:00", endTime: "2026-11-22 12:00:00" },
		)
		expect(parse(href)).toMatchObject({
			_tag: "Traces",
			search: {
				services: ["maple-ai"],
				spanNames: ["POST /mcp"],
				rootOnly: false,
				startTime: "2026-11-15 12:00:00",
				endTime: "2026-11-22 12:00:00",
				attributeFilters: [USER_FILTER],
			},
		})
	})

	it("keeps the namespace picked on the page, and the URL window until one resolves", () => {
		const href = operationTracesHref("usr_42", OPERATION, { namespace: "core", timePreset: "7d" }, null)
		expect(parse(href)).toMatchObject({
			_tag: "Traces",
			search: { namespaces: ["core"], timePreset: "7d", attributeFilters: [USER_FILTER] },
		})
	})
})
