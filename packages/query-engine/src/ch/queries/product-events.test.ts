import { expect, it } from "vitest"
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

it("productEventsFunnelQuery", () => {
	// scopes every table it reads to the org and derives an org-scoped result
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
	expect.soft(compiled.tenantScope).toBe("single-tenant")
	// product_events, session_replays (session step) and identity_links (person key).
	expect.soft(compiled.sql).toContain("FROM product_events")
	expect.soft(compiled.sql).toContain("FROM session_replays")
	expect.soft(compiled.sql).toContain("FROM identity_links")
	expect
		.soft(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(compiled.sql)).length)
		.toBeGreaterThanOrEqual(4)

	// rejects funnels it cannot compile
	expect
		.soft(rejection(productEventsFunnelQuery({ steps: [], keyBy: "person", windowSeconds: 60 })))
		.toBeInstanceOf(ProductEventsFunnelError)
	expect
		.soft(
			rejection(
				productEventsFunnelQuery({
					steps: [Arr.getUnsafe(STEPS, 0), REFERRAL],
					keyBy: "person",
					windowSeconds: 60,
				}),
			)?.message,
		)
		.toMatch(/only valid as step 1/)
	expect
		.soft(
			rejection(productEventsFunnelQuery({ steps: STEPS, keyBy: "person", windowSeconds: 0 }))?.message,
		)
		.toMatch(/windowSeconds/)
	expect
		.soft(
			rejection(
				productEventsFunnelQuery({
					steps: Array.from({ length: 11 }, () => Arr.getUnsafe(STEPS, 1)),
					keyBy: "person",
					windowSeconds: 60,
				}),
			)?.message,
		)
		.toMatch(/at most 10 steps/)
})

it("productEventsFunnelBreakdownQuery", () => {
	// groups persons by the first non-empty dimension value and keeps the top N by step-1 count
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
	expect.soft(compiled.tenantScope).toBe("single-tenant")
	const flat = oneLine(compiled.sql)
	expect.soft(flat).toContain("Attributes['plan'] AS dim")
	expect
		.soft(flat)
		.toContain("argMinIf(funnel_events.dim, funnel_events.ord, funnel_events.dim != '') AS group")
	expect.soft(flat).toContain("countIf(level >= 1) AS entered")
	expect.soft(flat).toContain("GROUP BY group ORDER BY entered DESC, group ASC LIMIT 5")
	expect
		.soft(flat)
		.toContain(
			"SELECT groups.group AS group, arrayJoin([1, 2, 3]) AS step, arrayElement(groups.counts, step) AS count",
		)
	expect.soft(flat).toContain("ORDER BY group ASC, step ASC")

	// reads the dimension straight off the session row on the session-step branch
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
	expect.soft(oneLine(sql)).toContain("0 AS s4, session_replays.Country AS dim FROM session_replays")

	// bounds the group limit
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

it("productEventNamesQuery", () => {
	{
		// lists names with their counts, most frequent first, counting only identities that are set
		const compiled = compileUnsafe(productEventNamesQuery({ limit: 25 }), params)
		expect.soft(compiled.tenantScope).toBe("single-tenant")
		const flat = oneLine(compiled.sql)
		// A person or a group is counted only where the event carries one: a bare `uniq` over the
		// key would count the empty string of an id-less event as one person.
		expect.soft(flat).toContain("(product_events.VisitorId != '' OR product_events.UserId != '')")
		expect.soft(flat).toContain("product_events.GroupId != ''")
		expect.soft(flat).toContain("WHERE product_events.OrgId = 'org_1'")
		expect.soft(flat).toContain("GROUP BY eventName, kind ORDER BY count DESC, eventName ASC LIMIT 25")
		expect.soft(flat).not.toContain("session_replays")
	}
	{
		// applies host directly and other filters through the session semi-join
		const { sql } = compileUnsafe(
			productEventNamesQuery({
				filters: { host: "maple.dev", referrerHost: "t.co", pagePath: "/pricing" },
			}),
			params,
		)
		const flat = oneLine(sql)
		expect
			.soft(flat)
			.toContain(
				"AND product_events.Host = 'maple.dev' AND product_events.SessionId IN (SELECT session_replays.SessionId AS sessionId FROM session_replays",
			)
		expect.soft(flat).toContain("AND session_replays.ReferrerHost = 't.co'")
		// pagePath narrows sessions through the navigation semi-join, not the events.
		expect
			.soft(flat)
			.toContain(
				"AND product_events.Kind = 'navigation' AND product_events.PagePath = '/pricing' GROUP BY sessionId)",
			)
	}
})

// The drop-off view's extras. Both walk each person's chain from the first
// step-1 event (`t1..tN`); timing takes quantiles of the gaps, leavers join
// every event of the population back onto the chain to find what came next.

it("funnel drop-off details", () => {
	{
		// walks the chain from the start that reached the deepest step and takes p50/p90 of the gaps
		const { sql } = compileUnsafe(
			Result.getOrThrow(
				productEventsFunnelTimingQuery({ steps: STEPS, keyBy: "person", windowSeconds: 3_600 }),
			),
			params,
		)
		// Rows that tie on the order key sort in step order.
		expect
			.soft(sql)
			.toContain(
				"arraySort(x -> (x.1, 1 - x.2, 1 - x.3, 1 - x.4), groupArray(tuple(ord, s1, s2, s3))) AS evs",
			)
		// The first step-1 row still inside the window when the deepest step was first reached.
		expect
			.soft(sql)
			.toContain(
				"arrayFirstIndex(x -> x.2 = 1 AND intDiv(x.1, 1048576) + 3600000 >= intDiv(reachedAt, 1048576), evs)",
			)
		// Each later step is the first matching row after the previous step's, by position.
		expect.soft(sql).toContain("arrayFirstIndex((x, i) -> x.3 = 1 AND i > i1, evs, arrayEnumerate(evs))")
		expect
			.soft(sql)
			.toContain("quantileIf(0.5)(toFloat64(intDiv(o2, 1048576) - intDiv(o1, 1048576)), level >= 2)")
		expect
			.soft(sql)
			.toContain("quantileIf(0.9)(toFloat64(intDiv(o3, 1048576) - intDiv(o2, 1048576)), level >= 3)")
		expect.soft(sql).toContain("arrayJoin([2, 3]) AS step")
		expect.soft(sql).toContain("arrayElement(totals.p50s, step) AS p50Ms")
	}
	{
		// finds the first event after the last step a leaver reached, top rows per step
		const { sql } = compileUnsafe(
			Result.getOrThrow(
				productEventsFunnelLeaversQuery({ steps: STEPS, keyBy: "visitor", windowSeconds: 3_600 }),
			),
			params,
		)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- steps are 1-based, the chain level 0-based
		expect.soft(sql).toContain("level + 1 AS step")
		expect.soft(sql).toContain("arrayElement([o1, o2, o3], level) AS lastOrd")
		expect.soft(sql).toContain("WHERE chain.level >= 1")
		expect.soft(sql).toContain("AND chain.level < 3")
		expect.soft(sql).toContain("coalesce(e.ord, 0) > d.lastOrd) AS next")
		// No identity join on a visitor key, so the branch's columns go unprefixed.
		expect
			.soft(sql)
			.toContain(
				"if((product_events.Kind IN ('navigation', 'screen') AND product_events.PagePath != ''), product_events.PagePath, product_events.EventName) AS name",
			)
		expect.soft(sql).toContain("groupArray(tuple(next, count))), 1, 6) AS head")
		expect.soft(sql).toContain("ORDER BY step ASC, count DESC, next ASC")
	}
})
