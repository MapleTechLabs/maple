import { describe, expect, it } from "vitest"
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

describe("productEventsPathsQuery", () => {
	it("scopes every table it reads to the org and derives an org-scoped result", () => {
		const compiled = compileUnsafe(Result.getOrThrow(productEventsPathsQuery(base)), params)
		expect(compiled.tenantScope).toBe("single-tenant")
		expect(compiled.sql).toContain("FROM identity_links")
		expect(
			Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(compiled.sql)).length,
		).toBeGreaterThanOrEqual(2)
	})

	it("names page views by path and applies include / exclude before sequencing", () => {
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
		expect(sql).toContain(
			"if((e.Kind IN ('navigation', 'screen') AND e.PagePath != ''), e.PagePath, e.EventName) AS name",
		)
		// The anchor row is exempt from its own kind and name filters.
		expect(sql).toContain(
			"(r.isAnchor = 1 OR (r.kind IN ('navigation', 'screen') AND r.name NOT IN ('heartbeat', '/')))",
		)
		expect(sql).toContain(
			"(e.Kind IN ('navigation', 'screen') AND e.PagePath = '/pricing') AND e.Host = 'maple.dev'",
		)
		expect(sql).not.toContain("identity_links")
	})

	it("rejects a definition the reader could not draw", () => {
		const reasons = (opts: ProductEventsPathsOpts) => {
			const built = productEventsPathsQuery(opts)
			return Result.isFailure(built) ? built.failure.reason : null
		}
		expect(reasons({ ...base, depth: 0 })).toBe("InvalidLimit")
		expect(reasons({ ...base, depth: 6 })).toBe("InvalidLimit")
		expect(reasons({ ...base, branches: 11 })).toBe("InvalidLimit")
		expect(reasons({ ...base, windowSeconds: 0 })).toBe("InvalidWindow")
		expect(reasons({ ...base, anchor: { kind: "event", eventName: " " } })).toBe("NoSteps")
		expect(reasons({ ...base, depth: 5, branches: 10 })).toBeNull()
		expect(reasons(base)).toBeNull()
	})
})
