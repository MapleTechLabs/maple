import { describe, expect, it } from "vitest"
import { ServiceName } from "@maple/domain"
import { QueryEngineExecuteRequest, type QuerySpec } from "@maple/domain/query-engine"
import {
	buildCacheKey,
	buildDirectRouteCacheKey,
	snapToWindow,
	snapWindowForQueryKind,
	cacheTtlForQueryKind,
} from "./cache-keys"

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

describe("cache lifetime", () => {
	it.each([
		["attributeKeys", 300],
		["metricScopes", 300],
		["attributeValues", 60],
		["promqlLabelValues", 60],
		["facets", 900],
		["timeseries", 15],
	] as const)("uses the same snap window and TTL for %s", (kind, seconds) => {
		expect(snapWindowForQueryKind(kind)).toBe(seconds)
		expect(cacheTtlForQueryKind(kind)).toBe(seconds)
	})
})

describe("buildCacheKey", () => {
	const series = { kind: "timeseries", source: "traces", metric: "count" } as const
	const request = (query: QuerySpec) =>
		new QueryEngineExecuteRequest({
			startTime: "2026-04-27 12:00:00",
			endTime: "2026-04-27 13:00:00",
			query,
		})
	const key = (query: QuerySpec) => buildCacheKey("org_1", "all", request(query))
	const api = ServiceName.make("api")
	const web = ServiceName.make("web")

	it("ignores key insertion order across query producers", () => {
		expect(key(series)).toBe(key({ metric: "count", source: "traces", kind: "timeseries" }))
	})
	it("ignores key order in nested filter objects", () => {
		expect(key({ ...series, filters: { errorsOnly: true, serviceName: api } })).toBe(
			key({ ...series, filters: { serviceName: api, errorsOnly: true } }),
		)
	})

	it("separates queries by value, org, data scope and time window", () => {
		const base = request(series)
		expect(key(series)).not.toBe(key({ ...series, metric: "error_rate" }))
		expect(key(series)).not.toBe(buildCacheKey("org_2", "all", base))
		expect(key(series)).not.toBe(buildCacheKey("org_1", "ns:3.api", base))
		expect(key(series)).not.toBe(
			buildCacheKey(
				"org_1",
				"all",
				new QueryEngineExecuteRequest({ ...base, endTime: "2026-04-27 13:01:00" }),
			),
		)
	})

	it("preserves order in group keys and projected columns", () => {
		const grouped = (groupByAttributeKeys: string[]) =>
			key({ ...series, groupBy: ["attribute"], filters: { groupByAttributeKeys } })
		expect(grouped(["a", "b"])).not.toBe(grouped(["b", "a"]))
		const list = (columns: string[]) => key({ kind: "list", source: "traces", columns })
		expect(list(["a", "b"])).not.toBe(list(["b", "a"]))
	})

	it("normalizes set-like filters regardless of element order or duplicates", () => {
		const breakdown = { kind: "breakdown", source: "logs", metric: "count", groupBy: "service" } as const
		const a = key({
			...breakdown,
			filters: {
				serviceNames: [web, api, web],
				severities: ["WARN", "ERROR"],
				excludedSeverities: ["DEBUG", "INFO"],
				attributeFilters: [{ key: "http.method", mode: "in", values: ["POST", "GET"] }],
			},
		})
		const b = key({
			...breakdown,
			filters: {
				serviceNames: [api, web],
				severities: ["ERROR", "WARN"],
				excludedSeverities: ["INFO", "DEBUG"],
				attributeFilters: [{ key: "http.method", mode: "in", values: ["GET", "POST"] }],
			},
		})
		expect(a).toBe(b)
	})

	it("accepts an explicit snapWindowSeconds override", () => {
		const query = { kind: "breakdown", source: "traces", metric: "count", groupBy: "service" } as const
		const r1 = new QueryEngineExecuteRequest({
			startTime: "2026-04-27 12:01:00",
			endTime: "2026-04-27 13:01:00",
			query,
		})
		const r2 = new QueryEngineExecuteRequest({
			startTime: "2026-04-27 12:04:00",
			endTime: "2026-04-27 13:04:00",
			query,
		})
		expect(buildCacheKey("org_1", "all", r1)).not.toBe(buildCacheKey("org_1", "all", r2))
		expect(buildCacheKey("org_1", "all", r1, 300)).toBe(buildCacheKey("org_1", "all", r2, 300))
		expect(buildCacheKey("org_1", "all", request(query), 0)).not.toBe(
			buildCacheKey("org_1", "all", r1, 300),
		)
	})

	it("keeps disjoint discovery ranges exact while nearby wide windows share results", () => {
		const keyFor = (startTime: string, endTime: string) =>
			buildCacheKey(
				"org_1",
				"all",
				new QueryEngineExecuteRequest({
					startTime,
					endTime,
					query: { kind: "facets", source: "logs" },
				}),
			)
		expect(keyFor("2026-04-27 12:01:00", "2026-04-27 12:02:00")).not.toBe(
			keyFor("2026-04-27 12:04:00", "2026-04-27 12:05:00"),
		)
		expect(keyFor("2026-04-27 12:01:00", "2026-04-27 13:01:00")).toBe(
			keyFor("2026-04-27 12:04:00", "2026-04-27 13:04:00"),
		)
	})
})

describe("buildDirectRouteCacheKey", () => {
	it("keeps exact nested bounds apart from aligned snapped bounds", () => {
		const key = (endTime: string) =>
			buildDirectRouteCacheKey("org_1", "all", "route", {
				input: { startTime: "2026-04-27 12:00:00", endTime },
			})
		expect(key("2026-04-27 12:00:15")).not.toBe(key("2026-04-27 12:00:20"))
		expect(key("2026-04-27 12:00:20")).toBe(key("2026-04-27 12:00:21"))
	})
	it("keeps the order of sort fields", () => {
		const key = (orderBy: string[]) => buildDirectRouteCacheKey("org_1", "all", "list", { orderBy })
		expect(key(["duration", "name"])).not.toBe(key(["name", "duration"]))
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
