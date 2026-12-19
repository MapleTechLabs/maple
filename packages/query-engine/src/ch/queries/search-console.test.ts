import { describe, expect, it } from "@effect/vitest"
import { String as Str } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	pageUrlVariants,
	searchConsoleOverviewQuery,
	searchConsoleTopPagesQuery,
	searchConsoleTopQueriesQuery,
} from "./search-console"
import { webAnalyticsEntryPagesQuery } from "./web-analytics"

const params = {
	orgId: OrgId.make("org_1"),
	siteUrl: "sc-domain:acme.dev",
	startDate: "2026-10-01 00:00:00",
	endDate: "2026-10-28 00:00:00",
}

const oneLine = (sql: string): string => Str.replace(/\s+/g, " ")(sql)

describe("searchConsoleOverviewQuery", () => {
	it("splits one site-grain scan into the window and the period before it", () => {
		const { sql, tenantScope, route } = compileUnsafe(searchConsoleOverviewQuery(), {
			...params,
			previousStartDate: "2026-09-03 00:00:00",
		})
		const flat = oneLine(sql)
		expect(tenantScope).toBe("single-tenant")
		expect(route).toBe("ingest")
		expect(flat).toContain("FROM search_console_daily")
		expect(flat).toContain("Grain = 'site'")
		expect(flat).toContain("SiteUrl = 'sc-domain:acme.dev'")
		expect(flat).toContain("Date >= '2026-09-03 00:00:00'")
		// Only each day's newest complete import counts: a marked one beats any newer unmarked rows.
		expect(flat).toContain(
			"argMax(search_console_daily.IngestedAt, tuple(search_console_daily.SearchType = 'web:complete', search_console_daily.IngestedAt)) AS ingestedAt",
		)
		expect(flat).toContain("AS newest ON search_console_daily.Date = newest.date")
		expect(flat).toContain("AND search_console_daily.IngestedAt >= newest.ingestedAt")
		expect(flat).toMatch(/sumIf\(latest\.clicks, latest\.date >= '2026-10-01 00:00:00'\)/)
		expect(flat).toMatch(/sumIf\(latest\.clicks, NOT \(latest\.date >= '2026-10-01 00:00:00'\)\)/)
	})
})

describe("pageUrlVariants", () => {
	it("keeps the exact URL and leaves the query string and fragment alone", () => {
		expect(pageUrlVariants("https://acme.dev/a?next=/")).toEqual([
			"https://acme.dev/a?next=/",
			"https://acme.dev/a/?next=/",
		])
		expect(pageUrlVariants("https://acme.dev/docs//")).toEqual([
			"https://acme.dev/docs//",
			"https://acme.dev/docs/",
		])
	})
})

describe("searchConsoleTopQueriesQuery / searchConsoleTopPagesQuery", () => {
	it("breaks ties on the busier row before the name, so zero-click rows are not alphabetical", () => {
		const byClicks = oneLine(compileUnsafe(searchConsoleTopQueriesQuery(), params).sql)
		expect(byClicks).toContain("ORDER BY clicks DESC, impressions DESC, query ASC")
		// Impressions cannot break their own ties, so clicks do.
		const byImpressions = oneLine(
			compileUnsafe(searchConsoleTopPagesQuery({ sortBy: "impressions" }), params).sql,
		)
		expect(byImpressions).toContain("ORDER BY impressions DESC, clicks DESC, page ASC")
	})
})

describe("webAnalyticsEntryPagesQuery", () => {
	it("counts sessions per landing page, narrowed to the given paths", () => {
		const { sql, tenantScope } = compileUnsafe(
			webAnalyticsEntryPagesQuery({ entryPaths: ["/", "/docs"], traffic: "humans" }),
			{ orgId: OrgId.make("org_1"), startTime: "2026-10-01 00:00:00", endTime: "2026-10-28 00:00:00" },
		)
		const flat = oneLine(sql)
		expect(tenantScope).toBe("single-tenant")
		expect(flat).toContain("FROM session_replays")
		// Repeated slashes collapse before matching, so `/docs//` is found as `/docs/`.
		expect(flat).toContain("replaceRegexpAll(visits.entryPath, '/{2,}', '/') IN ('/', '/docs')")
		expect(flat).toContain("GROUP BY host, entryPath")
		expect(flat).toContain("NOT (multiSearchAnyCaseInsensitive(session_replays.UserAgent")
	})
})
