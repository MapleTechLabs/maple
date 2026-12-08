import { describe, expect, it } from "vitest"
import { buildCacheKey, buildDirectRouteCacheKey, snapToWindow } from "@maple/query-engine/runtime"

describe("snapToWindow", () => {
	it("snaps within a single minute when window is 15s", () => {
		expect(snapToWindow("2026-04-27 12:34:42", 15)).toBe("2026-04-27 12:34:30")
		expect(snapToWindow("2026-04-27 12:34:00", 15)).toBe("2026-04-27 12:34:00")
		expect(snapToWindow("2026-04-27 12:34:14", 15)).toBe("2026-04-27 12:34:00")
	})

	it("crosses minute and hour boundaries cleanly for 5-min window", () => {
		expect(snapToWindow("2026-04-27 12:34:42", 300)).toBe("2026-04-27 12:30:00")
		expect(snapToWindow("2026-04-27 12:59:42", 300)).toBe("2026-04-27 12:55:00")
		expect(snapToWindow("2026-04-27 13:01:00", 300)).toBe("2026-04-27 13:00:00")
	})

	it("handles 1-min window across minute boundary", () => {
		expect(snapToWindow("2026-04-27 12:34:42", 60)).toBe("2026-04-27 12:34:00")
		expect(snapToWindow("2026-04-27 12:34:00", 60)).toBe("2026-04-27 12:34:00")
	})

	it("snaps fractional-second and T-separated warehouse timestamps identically to whole seconds", () => {
		expect(snapToWindow("2026-04-27 12:34:42.789", 15)).toBe("2026-04-27 12:34:30")
		expect(snapToWindow("2026-04-27T12:34:42", 15)).toBe("2026-04-27 12:34:30")
		expect(snapToWindow("2026-04-27T12:34:42.123456", 15)).toBe("2026-04-27 12:34:30")
	})

	it("returns input unchanged for malformed dates", () => {
		expect(snapToWindow("not-a-date", 15)).toBe("not-a-date")
		expect(snapToWindow("2026-04-27", 15)).toBe("2026-04-27")
		expect(snapToWindow("2026-04-27T12:34:42Z", 15)).toBe("2026-04-27T12:34:42Z")
	})

	it("returns input unchanged for invalid windows", () => {
		expect(snapToWindow("2026-04-27 12:34:42", 0)).toBe("2026-04-27 12:34:42")
		expect(snapToWindow("2026-04-27 12:34:42", -5)).toBe("2026-04-27 12:34:42")
		expect(snapToWindow("2026-04-27 12:34:42", 4000)).toBe("2026-04-27 12:34:42")
	})
})

describe("buildCacheKey", () => {
	const request = (query: Record<string, unknown>) =>
		({
			startTime: "2026-04-27 12:00:00",
			endTime: "2026-04-27 13:00:00",
			query,
		}) as never

	// The same widget reaches this path from the dashboard builder, a saved
	// template, and the MCP widget tools, and each builds its QuerySpec with a
	// different key insertion order — which `JSON.stringify` preserves. Hashing
	// that raw output minted one entry per producer for a single query: three
	// cold misses where there should have been one, with nothing in a trace to
	// attribute the loss to.
	it("is insensitive to the query's key insertion order", () => {
		const a = buildCacheKey(
			"org_1",
			"all",
			request({ kind: "timeseries", source: "traces", metric: "count" }),
		)
		const b = buildCacheKey(
			"org_1",
			"all",
			request({ metric: "count", source: "traces", kind: "timeseries" }),
		)
		expect(a).toBe(b)
	})

	it("is insensitive to key order in nested filter objects", () => {
		const a = buildCacheKey(
			"org_1",
			"all",
			request({ kind: "timeseries", filters: { env: "prod", service: "api" } }),
		)
		const b = buildCacheKey(
			"org_1",
			"all",
			request({ kind: "timeseries", filters: { service: "api", env: "prod" } }),
		)
		expect(a).toBe(b)
	})

	it("still separates queries that differ in value, org, or window", () => {
		const base = request({ kind: "timeseries", metric: "count" })
		expect(buildCacheKey("org_1", "all", base)).not.toBe(
			buildCacheKey("org_1", "all", request({ kind: "timeseries", metric: "errors" })),
		)
		expect(buildCacheKey("org_1", "all", base)).not.toBe(buildCacheKey("org_2", "all", base))
	})

	// Array order is meaningful — an ORDER BY list is not a set — so it must
	// stay part of the key, or two genuinely different queries would collide.
	it("keeps queries differing only in ordered array order apart", () => {
		const a = buildCacheKey("org_1", "all", request({ orderBy: ["duration", "name"] }))
		const b = buildCacheKey("org_1", "all", request({ orderBy: ["name", "duration"] }))
		expect(a).not.toBe(b)

		const g1 = buildCacheKey(
			"org_1",
			"all",
			request({ kind: "timeseries", filters: { groupByAttributeKeys: ["a", "b"] } }),
		)
		const g2 = buildCacheKey(
			"org_1",
			"all",
			request({ kind: "timeseries", filters: { groupByAttributeKeys: ["b", "a"] } }),
		)
		expect(g1).not.toBe(g2)

		const c1 = buildCacheKey("org_1", "all", request({ kind: "list", columns: ["a", "b"] }))
		const c2 = buildCacheKey("org_1", "all", request({ kind: "list", columns: ["b", "a"] }))
		expect(c1).not.toBe(c2)
	})

	it("normalizes allowlisted set-like filter arrays regardless of element order or duplicates", () => {
		const a = buildCacheKey(
			"org_1",
			"all",
			request({
				kind: "breakdown",
				filters: {
					serviceNames: ["web", "api", "web"],
					severities: ["WARN", "ERROR"],
					excludedSeverities: ["DEBUG", "INFO"],
					attributeFilters: [{ key: "http.method", mode: "in", values: ["POST", "GET"] }],
				},
			}),
		)
		const b = buildCacheKey(
			"org_1",
			"all",
			request({
				kind: "breakdown",
				filters: {
					serviceNames: ["api", "web"],
					severities: ["ERROR", "WARN"],
					excludedSeverities: ["INFO", "DEBUG"],
					attributeFilters: [{ key: "http.method", mode: "in", values: ["GET", "POST"] }],
				},
			}),
		)
		expect(a).toBe(b)
	})

	it("accepts an explicit snapWindowSeconds override", () => {
		const r1 = {
			startTime: "2026-04-27 12:01:00",
			endTime: "2026-04-27 13:01:00",
			query: { kind: "breakdown", source: "traces" },
		} as never
		const r2 = {
			startTime: "2026-04-27 12:04:00",
			endTime: "2026-04-27 13:04:00",
			query: { kind: "breakdown", source: "traces" },
		} as never
		expect(buildCacheKey("org_1", "all", r1)).not.toBe(buildCacheKey("org_1", "all", r2))
		expect(buildCacheKey("org_1", "all", r1, 300)).toBe(buildCacheKey("org_1", "all", r2, 300))
	})

	it("preserves set-array multiplicity in buildDirectRouteCacheKey when matchModes uses contains", () => {
		const single = buildDirectRouteCacheKey("org_1", "all", "logs", {
			startTime: "2026-04-27 12:00:00",
			endTime: "2026-04-27 13:00:00",
			serviceNames: ["prod"],
			matchModes: { serviceName: "contains" },
		})
		const duplicate = buildDirectRouteCacheKey("org_1", "all", "logs", {
			startTime: "2026-04-27 12:00:00",
			endTime: "2026-04-27 13:00:00",
			serviceNames: ["prod", "prod"],
			matchModes: { serviceName: "contains" },
		})
		expect(single).not.toBe(duplicate)
	})
})
