import { describe, expect, it } from "vitest"

import {
	compileFunnelStep,
	formatProductEventsFilterClause,
	parseFunnelStepFilter,
	parseProductEventsFilterClause,
} from "./funnel-filters"

describe("parseFunnelStepFilter", () => {
	it("rejects operators the funnel query cannot run, OR, duplicates and empty values", () => {
		expect(parseFunnelStepFilter('plan != "pro"')).toMatchObject({ ok: false })
		expect(parseFunnelStepFilter("plan contains pro")).toMatchObject({ ok: false })
		expect(parseFunnelStepFilter('plan = "a" OR plan = "b"')).toMatchObject({ ok: false })
		expect(parseFunnelStepFilter('plan = "a" AND plan = "b"')).toMatchObject({ ok: false })
		expect(parseFunnelStepFilter('plan = ""')).toMatchObject({ ok: false })
		expect(parseFunnelStepFilter("plan")).toMatchObject({ ok: false })
	})
})

describe("step drafts", () => {
	it("trims a page host and drops a blank one", () => {
		expect(compileFunnelStep({ kind: "page", pagePath: "/pricing", host: "  " })).toEqual({
			ok: true,
			value: { kind: "page", pagePath: "/pricing" },
		})
		expect(compileFunnelStep({ kind: "page", pagePath: "/pricing", host: " app.example.com " })).toEqual({
			ok: true,
			value: { kind: "page", pagePath: "/pricing", host: "app.example.com" },
		})
	})
})

it("population filter clause", () => {
	// rejects unknown keys, naming the vocabulary, and a bad visitor_type
	expect.soft(parseProductEventsFilterClause('plan = "pro"')).toMatchObject({
		ok: false,
		error: expect.stringContaining("utm.source"),
	})
	expect.soft(parseProductEventsFilterClause("visitor_type = vip")).toMatchObject({ ok: false })

	// prints stored filters in canonical key order and round-trips
	const text = formatProductEventsFilterClause({
		utmSource: "twitter",
		country: "DE",
		visitorType: "returning",
	})
	expect.soft(text).toBe('country = "DE" AND utm.source = "twitter" AND visitor_type = "returning"')
	expect.soft(parseProductEventsFilterClause(text)).toEqual({
		ok: true,
		value: { country: "DE", utmSource: "twitter", visitorType: "returning" },
	})
	expect.soft(formatProductEventsFilterClause(undefined)).toBe("")
})
