import { describe, expect, it } from "vitest"
import { Effect, Array as Arr, String as Str, Option } from "effect"
import { compileUnsafe, compileUnionUnsafe, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	cloudflareZoneBreakdownCoverageSQL,
	cloudflareZoneBreakdownTimeseriesSQL,
	cloudflareZoneBreakdownTotalsSQL,
	cloudflareZoneFacetsQuery,
} from "./cloudflare-infra-breakdowns"

import { OrgId } from "@maple/domain"

const zoneParams = {
	orgId: OrgId.make("org_1"),
	serviceName: "cloudflare/example.com",
	startTime: "2026-07-02 00:00:00.000",
	endTime: "2026-07-03 00:00:00.000",
}
const timeseriesParams = { ...zoneParams, bucketSeconds: 300 }

describe("cloudflareZoneBreakdownTotalsSQL", () => {
	it("keeps the row shape uniform by emitting literal zeros for absent measures", () => {
		// `by_client` has neither an errors nor a bytes metric, so both columns must still exist.
		const { sql } = compileUnsafe(cloudflareZoneBreakdownTotalsSQL("method"), zoneParams)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- row decode needs every column
		expect(sql).toContain("AS errors5xx")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- row decode needs every column
		expect(sql).toContain("AS bytes")
		expect(sql).toContain("MetricName IN ('cloudflare.http.requests.by_client')")
	})
})

describe("cloudflareZoneBreakdownTimeseriesSQL", () => {
	it("escapes topKeys rather than interpolating them raw", () => {
		const { sql } = compileUnsafe(
			cloudflareZoneBreakdownTimeseriesSQL("path", {}, ["/a'b"]),
			timeseriesParams,
		)
		expect(sql).toContain("'/a\\'b'")
	})
})

describe("cloudflareZoneFacetsQuery", () => {
	it("self-excludes each facet so a selection does not hide its siblings", () => {
		const { sql } = compileUnionUnsafe(
			cloudflareZoneFacetsQuery({ paths: ["/api"], hosts: ["a.example"] }),
			zoneParams,
		)
		const branches = Str.split("UNION ALL")(sql)
		const pathBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'path' AS facetType")(b)),
		)
		const countryBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'country' AS facetType")(b)),
		)
		const hostBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'host' AS facetType")(b)),
		)

		// The path facet still lists every path…
		expect(pathBranch).not.toContain("url.path'] IN")
		// …and the host facet still lists every host…
		expect(hostBranch).not.toContain("IN ('a.example')")
		// …while the host filter narrows the other main-cube facets.
		const cacheBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'cacheStatus' AS facetType")(b)),
		)
		expect(cacheBranch).toContain("IN ('a.example')")
		// The country facet reads a family carrying neither key, so neither filter applies.
		expect(countryBranch).not.toContain("url.path'] IN")
		expect(countryBranch).not.toContain("IN ('a.example')")
	})
})

describe("row schemas coerce ClickHouse string-encoded aggregates", () => {
	const decode = <T>(compiled: CompiledQuery<T>, rows: ReadonlyArray<Record<string, unknown>>) =>
		Effect.runSync(compiled.decodeRows(rows))

	it("coverage", () => {
		const compiled = compileUnsafe(cloudflareZoneBreakdownCoverageSQL("path"), zoneParams)
		const [row] = decode(compiled, [
			{ coverageStart: "2026-07-02T06:00:00.000Z", attributedRequests: "7" },
		])
		expect(row).toEqual({ coverageStart: "2026-07-02T06:00:00.000Z", attributedRequests: 7 })
	})
})
