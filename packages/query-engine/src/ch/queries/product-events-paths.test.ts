import { expect, it } from "vitest"
import { Result, Array as Arr, String as Str } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { productEventsPathsQuery, type ProductEventsPathsOpts } from "./product-events-paths"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-06-24 04:00:00",
	endTime: "2026-06-25 06:00:00",
}

const base: ProductEventsPathsOpts = {
	anchor: { kind: "event", eventName: "signup_completed" },
	direction: "after",
	depth: 3,
	branches: 4,
	keyBy: "person",
	windowSeconds: 86_400,
}

// Per person: the sorted events, cut at the anchor, bounded by the window,
// compacted and truncated to `depth` hops; then one row per hop with the top
// `branches` nodes per column named and the rest folded into `$other`.

it("productEventsPathsQuery", () => {
	// scopes every table it reads to the org and derives an org-scoped result
	const compiled = compileUnsafe(Result.getOrThrow(productEventsPathsQuery(base)), params)
	expect.soft(compiled.tenantScope).toBe("single-tenant")
	expect.soft(compiled.sql).toContain("FROM identity_links")
	expect
		.soft(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(compiled.sql)).length)
		.toBeGreaterThanOrEqual(2)

	// names page views by path and applies include / exclude before sequencing
	const { sql } = compileUnsafe(
		Result.getOrThrow(
			productEventsPathsQuery({
				...base,
				anchor: { kind: "page", pagePath: "/pricing", host: "maple.dev" },
				include: "pages",
				exclude: ["heartbeat", "/"],
				keyBy: "session",
			}),
		),
		params,
	)
	// No identity join on a session key, so the columns go unprefixed.
	expect
		.soft(sql)
		.toContain(
			"if((product_events.Kind IN ('navigation', 'screen') AND product_events.PagePath != ''), product_events.PagePath, product_events.EventName) AS name",
		)
	// The anchor row is exempt from its own kind and name filters.
	expect
		.soft(sql)
		.toContain(
			"(r.isAnchor = 1 OR (r.kind IN ('navigation', 'screen') AND r.name NOT IN ('heartbeat', '/')))",
		)
	expect
		.soft(sql)
		.toContain(
			"(product_events.Kind IN ('navigation', 'screen') AND product_events.PagePath = '/pricing') AND product_events.Host = 'maple.dev'",
		)
	expect.soft(sql).not.toContain("identity_links")

	// rejects a definition the reader could not draw
	const reasons = (opts: ProductEventsPathsOpts) => {
		const built = productEventsPathsQuery(opts)
		return Result.isFailure(built) ? built.failure.reason : null
	}
	expect.soft(reasons({ ...base, depth: 0 })).toBe("InvalidLimit")
	expect.soft(reasons({ ...base, depth: 6 })).toBe("InvalidLimit")
	expect.soft(reasons({ ...base, branches: 11 })).toBe("InvalidLimit")
	expect.soft(reasons({ ...base, windowSeconds: 0 })).toBe("InvalidWindow")
	expect.soft(reasons({ ...base, anchor: { kind: "event", eventName: " " } })).toBe("NoSteps")
	expect.soft(reasons({ ...base, depth: 5, branches: 10 })).toBeNull()
	expect.soft(reasons(base)).toBeNull()
})
