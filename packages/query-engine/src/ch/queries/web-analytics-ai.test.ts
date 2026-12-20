import { describe, expect, it } from "@effect/vitest"
import { String as Str } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	webAnalyticsAiCrawledPagesQuery,
	webAnalyticsAiCrawlerFormatsQuery,
	webAnalyticsAiCrawlersQuery,
	webAnalyticsAiReferralsQuery,
} from "./web-analytics-ai"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-09-19 00:00:00",
	endTime: "2026-09-26 00:00:00",
}

const oneLine = (sql: string): string => Str.replace(/\s+/g, " ")(sql)

describe("webAnalyticsAiReferralsQuery", () => {
	it("classifies by referrer first, then by UTM source", () => {
		const { sql, tenantScope } = compileUnsafe(
			webAnalyticsAiReferralsQuery({ bucketSeconds: 86_400 }),
			params,
		)
		expect(tenantScope).toBe("single-tenant")
		const flat = oneLine(sql)
		expect(flat).toContain("FROM session_replays")
		// `www.` is dropped before the exact host match.
		expect(flat).toContain(
			"transform(replaceRegexpOne(lower(session_replays.ReferrerHost), '^www\\\\.', ''), ['chatgpt.com'",
		)
		expect(flat).toContain("transform(lower(session_replays.UtmSource), ['chatgpt.com'")
		expect(flat).toMatch(
			/if\(transform\(replaceRegexpOne\(lower\(session_replays\.ReferrerHost\).* != '', transform/,
		)
		expect(flat).toContain("GROUP BY bucket, product")
	})
})

it("AI crawler queries", () => {
	{
		// counts requests by trace and pages only when the site served them
		const flat = oneLine(compileUnsafe(webAnalyticsAiCrawlersQuery({}), params).sql)
		expect.soft(flat).toContain("FROM ai_crawler_requests")
		expect.soft(flat).toContain("uniq(ai_crawler_requests.TraceId) AS requests")
		expect
			.soft(flat)
			.toContain(
				"uniqIf(ai_crawler_requests.TraceId, NOT (ai_crawler_requests.HttpStatus < 400)) AS failedRequests",
			)
		expect
			.soft(flat)
			.toContain(
				"uniqIf(concat(ai_crawler_requests.Host, ai_crawler_requests.Path), ai_crawler_requests.HttpStatus < 400) AS pages",
			)
		expect.soft(flat).toContain("GROUP BY crawler")
	}
	{
		// narrows by host and path only
		const flat = oneLine(
			compileUnsafe(
				webAnalyticsAiCrawlerFormatsQuery({ host: "maple.dev", pagePath: "/llms.txt" }),
				params,
			).sql,
		)
		expect.soft(flat).toContain("Host = 'maple.dev'")
		expect.soft(flat).toContain("Path = '/llms.txt'")
		expect.soft(flat).toContain("OrgId = 'org_1'")
	}
	{
		// lists only served pages, most read first
		const flat = oneLine(compileUnsafe(webAnalyticsAiCrawledPagesQuery({ limit: 10 }), params).sql)
		expect.soft(flat).toContain("AND ai_crawler_requests.HttpStatus < 400")
		expect.soft(flat).toContain("ORDER BY requests DESC LIMIT 10")
	}
})
