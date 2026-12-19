import { describe, expect, it } from "vitest"
import { compileUnsafe, compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	errorsByTypeQuery,
	errorsTimeseriesQuery,
	errorsSparkQuery,
	errorsSummaryQuery,
	errorDetailTracesQuery,
	errorsFacetsQuery,
	errorIssuesQuery,
	errorTickBootstrapIssuesQuery,
	errorTickEnvironmentsQuery,
	errorTickFirstErrorMinuteQuery,
	errorTickIssuesQuery,
	tracesDurationStatsQuery,
	tracesFacetsQuery,
} from "./errors"
import { OrgId } from "@maple/domain"
import { String as Str, Array as Arr, Option } from "effect"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
}

describe("errorsSparkQuery synthetic fingerprints", () => {
	it("drops fingerprints the warehouse cannot parse instead of failing the query", () => {
		// One alert-backed issue in the batch used to abort the whole request:
		// `toUInt64('alert:…')` is a query-level error, not a skipped row.
		const q = errorsSparkQuery({
			fingerprintHashes: ["123", "alert:28dd3389-5046-4ed7-8a8e-1bf147c1ddd6:all", "456"],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("alert:")
		expect(sql).toContain("FingerprintHash IN (toUInt64('123'), toUInt64('456'))")
	})

	it("matches nothing when every fingerprint is synthetic", () => {
		// Must not emit `IN ()`, which is a ClickHouse syntax error.
		const q = errorsSparkQuery({ fingerprintHashes: ["alert:abc:all", "planetscale:maple:oom"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("1 = 0")
		expect(sql).not.toContain("IN ()")
	})
})

describe("errorsSparkQuery", () => {
	it("buckets many fingerprints in one fingerprint-keyed scan", () => {
		const q = errorsSparkQuery({ fingerprintHashes: ["123", "456"] })
		const { sql } = compileUnsafe(q, baseParams)
		// Fingerprint-filtered, so it prunes on (OrgId, FingerprintHash, Timestamp).
		expect(sql).toContain("FROM error_events")
		expect(sql).not.toContain("FROM error_events_by_time")
		// Identity UInt64 must survive JSON as a string.
		expect(sql).toContain("toString(error_events.FingerprintHash) AS fingerprintHash")
		expect(sql).toContain("GROUP BY fingerprintHash, bucket")
		expect(sql).toContain("ORDER BY bucket ASC")
	})

	it("applies the services filter", () => {
		const q = errorsSparkQuery({ fingerprintHashes: ["123"], services: ["api"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName IN")
	})
})

describe("errorsByTypeQuery", () => {
	it("applies rootOnly filter", () => {
		const q = errorsByTypeQuery({ rootOnly: true })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ParentSpanId = ''")
	})

	it("applies services filter", () => {
		const q = errorsByTypeQuery({ services: ["api", "web"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName IN ('api', 'web')")
	})

	it("applies deploymentEnvs filter", () => {
		const q = errorsByTypeQuery({ deploymentEnvs: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("DeploymentEnv IN ('production')")
	})

	it("filters by fingerprint hash (stable identity round-trip)", () => {
		const q = errorsByTypeQuery({ fingerprintHashes: ["12345678901234567890"] })
		const { sql } = compileUnsafe(q, baseParams)
		// Fingerprint-constrained scans use the fingerprint-ordered table.
		expect(sql).not.toContain("FROM error_events_by_time")
	})

	it("applies custom limit", () => {
		const q = errorsByTypeQuery({ limit: 25 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 25")
	})

	it("escapes LIKE wildcards in the namespace prefix", () => {
		const q = errorsByTypeQuery({ unexpectedIdentity: { namespacePrefix: "my_app%", markerLabels: [] } })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("NOT LIKE 'my\\\\_app\\\\%%'")
	})
})

describe("errorsTimeseriesQuery", () => {
	it("applies services filter", () => {
		const q = errorsTimeseriesQuery({ fingerprintHash: "1", services: ["api"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName IN ('api')")
	})
})

describe("errorsSummaryQuery", () => {
	it("reads whole hours from service_usage and the partial end hours from raw spans", () => {
		// A sub-hour window has no whole hour; reading only the hourly rollup made its
		// denominator 0 and the error rate 0%.
		const { sql } = compileUnsafe(errorsSummaryQuery({}), {
			...baseParams,
			startTime: "2024-01-01 10:15:00",
			endTime: "2024-01-01 11:15:00",
		})
		expect(sql).toContain("FROM service_usage")
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("toStartOfHour(toDateTime('2024-01-01 10:15:00'))")
		expect(sql).toMatch(/Hour >= if\(/)
		expect(sql).toMatch(/Timestamp < if\(/)
	})

	it("applies rootOnly and services filters", () => {
		const q = errorsSummaryQuery({ rootOnly: true, services: ["api"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ParentSpanId = ''")
		expect(sql).toContain("ServiceName IN ('api')")
		expect(sql).toContain("FROM trace_list_mv")
	})

	it("applies deploymentEnvs filter", () => {
		const q = errorsSummaryQuery({ deploymentEnvs: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(traces.ResourceAttributes['deployment.environment.name'], ''), traces.ResourceAttributes['deployment.environment']) IN ('production')",
		)
		expect(sql).toContain("FROM traces")
	})
})

describe("errorDetailTracesQuery", () => {
	it("applies rootOnly filter", () => {
		const q = errorDetailTracesQuery({ fingerprintHash: "1", rootOnly: true })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ParentSpanId = ''")
	})

	it("applies services filter", () => {
		const q = errorDetailTracesQuery({ fingerprintHash: "1", services: ["api", "web"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName IN ('api', 'web')")
	})

	it("applies deploymentEnvs filter to the occurrence subquery", () => {
		const q = errorDetailTracesQuery({ fingerprintHash: "1", deploymentEnvs: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("DeploymentEnv IN ('production')")
		// Absent unless asked for: the span read has no environment column to filter.
		const unfiltered = compileUnsafe(errorDetailTracesQuery({ fingerprintHash: "1" }), baseParams).sql
		expect(unfiltered).not.toContain("DeploymentEnv")
	})

	it("applies custom limit", () => {
		const q = errorDetailTracesQuery({ fingerprintHash: "1", limit: 20 })
		const { sql } = compileUnsafe(q, baseParams)
		// The limit applies to the error subquery
		expect(sql).toContain("LIMIT 20")
	})

	// Any `StatusCode = 'Error'` span is usually a caller the error propagated
	// through: 6 of 8 samples for a payment-service fingerprint reported the
	// api-gateway span. The error span is the fingerprint's own occurrence.
	it("reports the fingerprint's own span, not any failing span in the trace", () => {
		const q = errorDetailTracesQuery({ fingerprintHash: "1" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("StatusCode = 'Error'")
		expect(sql).toContain("argMax(error_events.SpanId, error_events.Timestamp) AS occurrenceSpanId")
		expect(sql).toContain("ORDER BY lastErrorSeen DESC, TraceId DESC")
		expect(sql).toContain("ON traces.TraceId = occurrence.TraceId")
		const onOccurrence = "traces.SpanId = occurrence.occurrenceSpanId"
		expect(sql).toContain(`anyIf(traces.StatusMessage, ${onOccurrence}) AS errorMessage`)
		expect(sql).toContain(`anyIf(traces.SpanId, ${onOccurrence}) AS errorSpanId`)
		expect(sql).toContain(`anyIf(traces.SpanName, ${onOccurrence}) AS errorSpanName`)
		expect(sql).toContain(`anyIf(traces.ServiceName, ${onOccurrence}) AS errorServiceName`)
	})

	it("names the error each trace was sampled for", () => {
		const { sql } = compileUnsafe(errorDetailTracesQuery({ fingerprintHash: "1" }), baseParams)
		expect(sql).toContain("any(occurrence.occurrenceLabel) AS errorLabel")
		expect(sql).toContain("any(occurrence.occurrenceExceptionType) AS exceptionType")
		expect(sql).toContain("any(occurrence.occurrenceExceptionMessage) AS exceptionMessage")
	})
})

// Exclusions on the fingerprint-resolving query. The errors list is issue-first until a facet is
// active, at which point it asks the warehouse which fingerprints survive — so an exclusion has to
// narrow that set or it never reaches the rows at all.

describe("errorsByTypeQuery exclusions", () => {
	it("emits NOT IN for every excluded dimension", () => {
		const q = errorsByTypeQuery({
			excludedServices: ["noisy"],
			excludedDeploymentEnvs: ["staging"],
			excludedErrorLabels: ["TimeoutError"],
			excludedServiceVersions: ["1.4.2"],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName NOT IN ('noisy')")
		expect(sql).toContain("DeploymentEnv NOT IN ('staging')")
		expect(sql).toContain("ErrorLabel NOT IN ('TimeoutError')")
		expect(sql).toContain("ServiceVersion NOT IN ('1.4.2')")
	})

	it("combines with the inclusion on the same dimension", () => {
		const q = errorsByTypeQuery({ services: ["api", "web"], excludedServices: ["noisy"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName IN ('api', 'web')")
		expect(sql).toContain("ServiceName NOT IN ('noisy')")
	})
})

describe("errorsFacetsQuery", () => {
	it("filters by error label and service version", () => {
		// The "Error Type" sidebar section shipped without a filter behind it:
		// the route passed `errorTypes` into a request schema that had no such
		// field, so decode dropped it and selecting a type changed nothing.
		const q = errorsFacetsQuery({ errorLabels: ["TypeError"], serviceVersions: ["1.4.2"] })
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("ErrorLabel IN ('TypeError')")
		expect(sql).toContain("ServiceVersion IN ('1.4.2')")
	})

	it("applies all optional filters", () => {
		const q = errorsFacetsQuery({
			rootOnly: true,
			services: ["api"],
			deploymentEnvs: ["prod"],
			fingerprintHashes: ["123"],
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("FROM error_events")
		expect(sql).not.toContain("FROM error_events_by_time")
		expect(sql).toContain("ParentSpanId = ''")
		expect(sql).toContain("ServiceName IN ('api')")
		expect(sql).toContain("DeploymentEnv IN ('prod')")
		expect(sql).toContain("FingerprintHash IN (toUInt64('123'))")
	})

	it("counts issues, not occurrences", () => {
		// The sidebar filters a list of issue rows, so its counts have to be in
		// issues. count() reported occurrences: one runaway dev loop read 183.1K
		// beside a list of a dozen issues.
		const q = errorsFacetsQuery({})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("uniq(error_events_by_time.FingerprintHash) AS count")
		expect(sql).not.toContain("count() AS count")
	})

	it("leaves each section's own dimension unfiltered", () => {
		// Ticking `api` must not zero every other service in the Service section,
		// or there is no way to widen the selection again.
		const q = errorsFacetsQuery({ services: ["api"], deploymentEnvs: ["prod"] })
		const { sql } = compileUnionUnsafe(q, baseParams)
		const branches = Str.split("UNION ALL")(sql)
		const serviceBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'service' AS facetType")(b)),
		)
		const envBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'environment' AS facetType")(b)),
		)

		expect(serviceBranch).not.toContain("ServiceName IN ('api')")
		expect(serviceBranch).toContain("DeploymentEnv IN ('prod')")
		expect(envBranch).toContain("ServiceName IN ('api')")
		expect(envBranch).not.toContain("DeploymentEnv IN ('prod')")
	})

	it("leaves a section's own EXCLUSIONS unfiltered too", () => {
		// The half that is easy to miss. If the Service section applied
		// `excludedServices`, the service you just excluded would count zero in the
		// very section you excluded it from — and there would be no row to untick.
		const q = errorsFacetsQuery({ excludedServices: ["noisy"], excludedDeploymentEnvs: ["staging"] })
		const { sql } = compileUnionUnsafe(q, baseParams)
		const branches = Str.split("UNION ALL")(sql)
		const serviceBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'service' AS facetType")(b)),
		)
		const envBranch = Option.getOrThrow(
			Arr.findFirst(branches, (b) => Str.includes("'environment' AS facetType")(b)),
		)

		expect(serviceBranch).not.toContain("ServiceName NOT IN ('noisy')")
		expect(serviceBranch).toContain("DeploymentEnv NOT IN ('staging')")
		expect(envBranch).toContain("ServiceName NOT IN ('noisy')")
		expect(envBranch).not.toContain("DeploymentEnv NOT IN ('staging')")
	})

	it("emits NOT IN for every excluded dimension", () => {
		const q = errorsFacetsQuery({
			excludedServices: ["noisy"],
			excludedDeploymentEnvs: ["staging"],
			excludedErrorLabels: ["TimeoutError"],
			excludedServiceVersions: ["1.4.2"],
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName NOT IN ('noisy')")
		expect(sql).toContain("DeploymentEnv NOT IN ('staging')")
		expect(sql).toContain("ErrorLabel NOT IN ('TimeoutError')")
		expect(sql).toContain("ServiceVersion NOT IN ('1.4.2')")
	})
})

describe("errorIssuesQuery", () => {
	it("uses the time-ordered table for broad issue scans", () => {
		const q = errorIssuesQuery({ services: ["api"] })
		const { sql } = compileUnsafe(q, baseParams)

		expect(sql).toContain("FROM error_events_by_time")
		expect(sql).toContain("ServiceName IN ('api')")
	})

	it("uses the fingerprint-ordered table for constrained issue scans", () => {
		const q = errorIssuesQuery({ fingerprintHashes: ["123"] })
		const { sql } = compileUnsafe(q, baseParams)

		expect(sql).toContain("FROM error_events")
		expect(sql).not.toContain("FROM error_events_by_time")
		expect(sql).toContain("FingerprintHash IN (toUInt64('123'))")
	})
})

describe("errorTickIssuesQuery", () => {
	it("scans the minute rollup with a half-open window and no truncating limit", () => {
		const { sql } = compileUnsafe(errorTickIssuesQuery(), baseParams)

		expect(sql).not.toContain("LIMIT")
	})
})

describe("errorTickFirstErrorMinuteQuery", () => {
	it("reads the org's earliest minute in the window from the minute rollup", () => {
		const { sql } = compileUnsafe(errorTickFirstErrorMinuteQuery(), baseParams)

		expect(sql).toContain("ORDER BY minute ASC")
		expect(sql).toContain("LIMIT 1")
	})
})

describe("errorTickBootstrapIssuesQuery", () => {
	it("bootstraps once from raw events without a truncating limit", () => {
		const { sql } = compileUnsafe(errorTickBootstrapIssuesQuery(), baseParams)

		expect(sql).not.toContain("LIMIT")
	})
})

describe("tracesFacetsQuery", () => {
	it("applies namespace filter", () => {
		const q = tracesFacetsQuery({ namespace: "team-a" })
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("ServiceNamespace = 'team-a'")
	})

	it("applies serviceName filter", () => {
		const q = tracesFacetsQuery({ serviceName: "api" })
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
	})

	it("applies hasError filter", () => {
		const q = tracesFacetsQuery({ hasError: true })
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("HasError = 1")
	})

	it("applies contains match mode for serviceName", () => {
		const q = tracesFacetsQuery({
			serviceName: "api",
			matchModes: { serviceName: "contains" },
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("positionCaseInsensitive(trace_list_mv.ServiceName, 'api') > 0")
	})

	it("applies attribute filter with TraceId IN subquery and bloom prefilters", () => {
		const q = tracesFacetsQuery({
			attributeFilterKey: "http.method",
			attributeFilterValue: "GET",
			serviceName: "api",
			attributeIndexMode: "bloom",
			facet: "service",
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).not.toContain("EXISTS")
		expect(sql).toContain("trace_list_mv.TraceId IN (SELECT")
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("trace_list_mv.ServiceName = 'api'")
		expect(sql).not.toContain("traces.ServiceName = 'api'")
		expect(sql).toContain("has(mapKeys(SpanAttributes), 'http.method')")
		expect(sql).toContain("has(mapValues(SpanAttributes), 'GET')")
	})

	it("applies resource filter with TraceId IN subquery and contains match mode", () => {
		const q = tracesFacetsQuery({
			resourceFilterKey: "host.name",
			resourceFilterValue: "server-1",
			resourceFilterValueMatchMode: "contains",
			attributeIndexMode: "bloom",
			facet: "service",
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).not.toContain("EXISTS")
		expect(sql).toContain("trace_list_mv.TraceId IN (SELECT")
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("positionCaseInsensitive(ResourceAttributes['host.name'], 'server-1') > 0")
	})

	it("applies resource filter bloom prefilters for exact matches", () => {
		const q = tracesFacetsQuery({
			resourceFilterKey: "host.name",
			resourceFilterValue: "server-1",
			attributeIndexMode: "bloom",
			facet: "service",
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("trace_list_mv.TraceId IN (SELECT")
		expect(sql).toContain("has(mapKeys(ResourceAttributes), 'host.name')")
		expect(sql).toContain("has(mapValues(ResourceAttributes), 'server-1')")
	})

	it("keeps the outer service filter out of the attribute trace-ID subquery so downstream spans match", () => {
		const q = tracesFacetsQuery({
			serviceName: "checkout",
			attributeFilterKey: "payment.provider",
			attributeFilterValue: "stripe",
			facet: "service",
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		const subqueryMatch = Str.match(/trace_list_mv\.TraceId IN \(([\s\S]*?)\)\s*GROUP BY/)(sql)
		expect(Option.isSome(subqueryMatch)).toBe(true)
		if (Option.isSome(subqueryMatch)) {
			expect(subqueryMatch.value[1]).not.toContain("ServiceName")
		}
		expect(sql).toContain("trace_list_mv.ServiceName = 'checkout'")
	})

	it("compiles only the requested branch when facet is set", () => {
		const q = tracesFacetsQuery({ facet: "service" })
		const { sql } = compileUnionUnsafe(q, baseParams)
		// The only UNION left is the branch's own two tiers.
		expect(Arr.fromIterable(Str.matchAll(/UNION ALL/g)(sql))).toHaveLength(1)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the facet label proves which branch compiled
		expect(sql).toContain("'service' AS facetType")
		expect(sql).not.toContain("'spanName' AS facetType")
		expect(sql).not.toContain("'errorCount' AS facetType")
		// Same shape as the branch inside the full union: count-desc, limit 50.
		expect(sql).toContain("ORDER BY count DESC")
		expect(sql).toContain("LIMIT 50")
	})

	it("keeps the non-service branch empty-value guard when facet-scoped", () => {
		const q = tracesFacetsQuery({ facet: "deploymentEnv" })
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(Arr.fromIterable(Str.matchAll(/UNION ALL/g)(sql))).toHaveLength(1)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the facet label proves which branch compiled
		expect(sql).toContain("'deploymentEnv' AS facetType")
		// On both tiers.
		expect(Arr.fromIterable(Str.matchAll(/DeploymentEnv != ''/g)(sql))).toHaveLength(2)
		expect(sql).toContain("LIMIT 20")
	})
})

describe("trace facets rollup routing", () => {
	it("reads whole hours from trace_facets_hourly and the partial ends from trace_list_mv", () => {
		const filters = { serviceNames: ["api", "web"], hasError: true, deploymentEnvs: ["production"] }
		for (const sql of [
			compileUnionUnsafe(tracesFacetsQuery({ ...filters, facet: "spanName" }), baseParams).sql,
			compileUnsafe(tracesDurationStatsQuery(filters), baseParams).sql,
		]) {
			expect(sql).toContain("FROM trace_facets_hourly")
			expect(sql).toContain("FROM trace_list_mv")
			// Every filter reaches both tiers.
			expect(Arr.fromIterable(Str.matchAll(/ServiceName IN \('api', 'web'\)/g)(sql))).toHaveLength(2)
			expect(Arr.fromIterable(Str.matchAll(/HasError = 1/g)(sql))).toHaveLength(2)
			expect(Arr.fromIterable(Str.matchAll(/DeploymentEnv = 'production'/g)(sql))).toHaveLength(2)
		}
	})

	it("reads only trace_list_mv, for the whole window, when the rollup cannot answer", () => {
		for (const opts of [
			{ rawOnly: true },
			{ minDurationMs: 100 },
			{ maxDurationMs: 100 },
			{ attributeFilterKey: "http.route", attributeFilterValue: "/users" },
			{ resourceFilterKey: "host.name", resourceFilterValue: "web-1" },
		]) {
			const facets = compileUnionUnsafe(tracesFacetsQuery(opts), baseParams).sql
			expect(facets, JSON.stringify(opts)).not.toContain("trace_facets_hourly")
			expect(facets, JSON.stringify(opts)).not.toContain("INTERVAL 1 HOUR")
			const filtered = "attributeFilterKey" in opts || "resourceFilterKey" in opts
			expect(
				Arr.fromIterable(Str.matchAll(/FROM trace_list_mv/g)(facets)),
				JSON.stringify(opts),
			).toHaveLength(filtered ? 1 : 7)
		}
		const stats = compileUnsafe(tracesDurationStatsQuery({ rawOnly: true }), baseParams).sql
		expect(stats).not.toContain("trace_facets_hourly")
		expect(stats).not.toContain("INTERVAL 1 HOUR")
	})
})

describe("errorTickEnvironmentsQuery", () => {
	it("groups DeploymentEnv and ServiceVersion per fingerprint over the half-open window", () => {
		const compiled = compileUnsafe(
			errorTickEnvironmentsQuery({ fingerprintHashes: ["123", "alert:synthetic"] }),
			baseParams,
		)
		expect(compiled.sql).toContain("FROM error_events")
		expect(compiled.sql).toContain("FingerprintHash IN (toUInt64('123'))")
		expect(compiled.sql).not.toContain("alert:synthetic")
		expect(compiled.sql).toContain("GROUP BY fingerprintHash, deploymentEnv")
		expect(
			compiled.decodeRows([
				{ fingerprintHash: "123", deploymentEnv: "qa", serviceVersions: ["v2"], count: 3 },
			]),
		).toBeDefined()
	})

	it("returns a false predicate when no warehouse fingerprints remain", () => {
		const { sql } = compileUnsafe(errorTickEnvironmentsQuery({ fingerprintHashes: [] }), baseParams)
		expect(sql).toContain("1 = 0")
	})
})
