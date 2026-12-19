import { describe, expect, it } from "vitest"
import { Result, String as Str, Array as Arr } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	productEventsFunnelQuery,
	productEventsFunnelBreakdownQuery,
	productEventNamesQuery,
	productEventsFunnelTimingQuery,
	productEventsFunnelLeaversQuery,
	ProductEventsFunnelError,
	type FunnelStep,
} from "./product-events"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-06-24 04:00:00",
	endTime: "2026-06-25 06:00:00",
}

const STEPS: ReadonlyArray<FunnelStep> = [
	{ kind: "page", pagePath: "/pricing", host: "maple.dev" },
	{ kind: "event", eventName: "signup_completed" },
	{ kind: "event", eventName: "plan_started", attributeEquals: { plan: "startup" } },
]
const REFERRAL: FunnelStep = { kind: "session", dimension: "referrerHost", value: "news.ycombinator.com" }

const oneLine = (sql: string): string => Str.replace(/\s+/g, " ")(sql)

const rejection = (built: Result.Result<unknown, ProductEventsFunnelError>) =>
	Result.isFailure(built) ? built.failure : undefined

// One walk per person over the rows matching any step, then
// `countIf(level >= n)` per step, unpacked to `{ step, count }` rows.

describe("productEventsFunnelQuery", () => {
	it("scopes every table it reads to the org and derives an org-scoped result", () => {
		const compiled = compileUnsafe(
			Result.getOrThrow(
				productEventsFunnelQuery({
					steps: [REFERRAL, ...STEPS],
					keyBy: "person",
					windowSeconds: 86_400,
				}),
			),
			params,
		)
		expect(compiled.tenantScope).toBe("single-tenant")
		// product_events, session_replays (session step) and identity_links (person key).
		expect(compiled.sql).toContain("FROM product_events")
		expect(compiled.sql).toContain("FROM session_replays")
		expect(compiled.sql).toContain("FROM identity_links")
		expect(
			Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(compiled.sql)).length,
		).toBeGreaterThanOrEqual(4)
	})

	it("rejects funnels it cannot compile", () => {
		expect(
			rejection(productEventsFunnelQuery({ steps: [], keyBy: "person", windowSeconds: 60 })),
		).toBeInstanceOf(ProductEventsFunnelError)
		expect(
			rejection(
				productEventsFunnelQuery({
					steps: [Arr.getUnsafe(STEPS, 0), REFERRAL],
					keyBy: "person",
					windowSeconds: 60,
				}),
			)?.message,
		).toMatch(/only valid as step 1/)
		expect(
			rejection(productEventsFunnelQuery({ steps: STEPS, keyBy: "person", windowSeconds: 0 }))?.message,
		).toMatch(/windowSeconds/)
		expect(
			rejection(
				productEventsFunnelQuery({
					steps: Array.from({ length: 11 }, () => Arr.getUnsafe(STEPS, 1)),
					keyBy: "person",
					windowSeconds: 60,
				}),
			)?.message,
		).toMatch(/at most 10 steps/)
	})
})

describe("productEventsFunnelBreakdownQuery", () => {
	it("groups persons by the first non-empty dimension value and keeps the top N by step-1 count", () => {
		const compiled = compileUnsafe(
			Result.getOrThrow(
				productEventsFunnelBreakdownQuery({
					steps: STEPS,
					keyBy: "visitor",
					windowSeconds: 3_600,
					breakdownBy: "attribute:plan",
					limit: 5,
				}),
			),
			params,
		)
		expect(compiled.tenantScope).toBe("single-tenant")
		const flat = oneLine(compiled.sql)
		expect(flat).toContain("Attributes['plan'] AS dim")
		expect(flat).toContain(
			"argMinIf(funnel_events.dim, funnel_events.ord, funnel_events.dim != '') AS group",
		)
		expect(flat).toContain("countIf(level >= 1) AS entered")
		expect(flat).toContain("GROUP BY group ORDER BY entered DESC, group ASC LIMIT 5")
		expect(flat).toContain(
			"SELECT groups.group AS group, arrayJoin([1, 2, 3]) AS step, arrayElement(groups.counts, step) AS count",
		)
		expect(flat).toContain("ORDER BY group ASC, step ASC")
	})

	it("reads the dimension straight off the session row on the session-step branch", () => {
		const { sql } = compileUnsafe(
			Result.getOrThrow(
				productEventsFunnelBreakdownQuery({
					steps: [REFERRAL, ...STEPS],
					keyBy: "visitor",
					windowSeconds: 3_600,
					breakdownBy: "country",
				}),
			),
			params,
		)
		expect(oneLine(sql)).toContain("0 AS s4, s.Country AS dim FROM session_replays AS s")
	})

	it("bounds the group limit", () => {
		expect(() =>
			Result.getOrThrow(
				productEventsFunnelBreakdownQuery({
					steps: STEPS,
					keyBy: "visitor",
					windowSeconds: 60,
					breakdownBy: "host",
					limit: 21,
				}),
			),
		).toThrow(/1\.\.20/)
	})
})

describe("productEventNamesQuery", () => {
	it("lists names with their counts, most frequent first, counting only identities that are set", () => {
		const compiled = compileUnsafe(productEventNamesQuery({ limit: 25 }), params)
		expect(compiled.tenantScope).toBe("single-tenant")
		const flat = oneLine(compiled.sql)
		// A person or a group is counted only where the event carries one: a bare `uniq` over the
		// key would count the empty string of an id-less event as one person.
		expect(flat).toContain("(product_events.VisitorId != '' OR product_events.UserId != '')")
		expect(flat).toContain("product_events.GroupId != ''")
		expect(flat).toContain("WHERE product_events.OrgId = 'org_1'")
		expect(flat).toContain("GROUP BY eventName, kind ORDER BY count DESC, eventName ASC LIMIT 25")
		expect(flat).not.toContain("session_replays")
	})

	it("applies host directly and other filters through the session semi-join", () => {
		const { sql } = compileUnsafe(
			productEventNamesQuery({
				filters: { host: "maple.dev", referrerHost: "t.co", pagePath: "/pricing" },
			}),
			params,
		)
		const flat = oneLine(sql)
		expect(flat).toContain(
			"AND product_events.Host = 'maple.dev' AND product_events.SessionId IN (SELECT session_replays.SessionId AS sessionId FROM session_replays",
		)
		expect(flat).toContain("AND session_replays.ReferrerHost = 't.co'")
		// pagePath narrows sessions through the navigation semi-join, not the events.
		expect(flat).toContain(
			"AND product_events.Kind = 'navigation' AND product_events.PagePath = '/pricing' GROUP BY sessionId)",
		)
	})
})

// The drop-off view's extras. Both walk each person's chain from the first
// step-1 event (`t1..tN`); timing takes quantiles of the gaps, leavers join
// every event of the population back onto the chain to find what came next.

describe("funnel drop-off details", () => {
	it("walks the chain from the start that reached the deepest step and takes p50/p90 of the gaps", () => {
		const { sql } = compileUnsafe(
			Result.getOrThrow(
				productEventsFunnelTimingQuery({ steps: STEPS, keyBy: "person", windowSeconds: 3_600 }),
			),
			params,
		)
		// Rows that tie on the order key sort in step order.
		expect(sql).toContain(
			"arraySort(x -> (x.1, 1 - x.2, 1 - x.3, 1 - x.4), groupArray(tuple(ord, s1, s2, s3))) AS evs",
		)
		// The first step-1 row still inside the window when the deepest step was first reached.
		expect(sql).toContain(
			"arrayFirstIndex(x -> x.2 = 1 AND intDiv(x.1, 1048576) + 3600000 >= intDiv(reachedAt, 1048576), evs)",
		)
		// Each later step is the first matching row after the previous step's, by position.
		expect(sql).toContain("arrayFirstIndex((x, i) -> x.3 = 1 AND i > i1, evs, arrayEnumerate(evs))")
		expect(sql).toContain(
			"quantileIf(0.5)(toFloat64(intDiv(o2, 1048576) - intDiv(o1, 1048576)), level >= 2)",
		)
		expect(sql).toContain(
			"quantileIf(0.9)(toFloat64(intDiv(o3, 1048576) - intDiv(o2, 1048576)), level >= 3)",
		)
		expect(sql).toContain("arrayJoin([2, 3]) AS step")
		expect(sql).toContain("arrayElement(totals.p50s, step) AS p50Ms")
	})

	it("finds the first event after the last step a leaver reached, top rows per step", () => {
		const { sql } = compileUnsafe(
			Result.getOrThrow(
				productEventsFunnelLeaversQuery({ steps: STEPS, keyBy: "visitor", windowSeconds: 3_600 }),
			),
			params,
		)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- steps are 1-based, the chain level 0-based
		expect(sql).toContain("level + 1 AS step")
		expect(sql).toContain("arrayElement([o1, o2, o3], level) AS lastOrd")
		expect(sql).toContain("WHERE chain.level >= 1")
		expect(sql).toContain("AND chain.level < 3")
		expect(sql).toContain("coalesce(e.ord, 0) > d.lastOrd) AS next")
		// No identity join on a visitor key, so the branch's columns go unprefixed.
		expect(sql).toContain(
			"if((e.Kind IN ('navigation', 'screen') AND e.PagePath != ''), e.PagePath, e.EventName) AS name",
		)
		expect(sql).toContain("groupArray(tuple(next, count))), 1, 6) AS head")
		expect(sql).toContain("ORDER BY step ASC, count DESC, next ASC")
	})
})
