import { describe, expect, it } from "vitest"
import { compileUnsafe, compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	errorsByTypeQuery,
	errorDetailTracesQuery,
	errorsFacetsQuery,
	errorIssuesQuery,
	errorTickEnvironmentsQuery,
	errorTickFirstErrorMinuteQuery,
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

describe("errorsByTypeQuery", () => {
	it("escapes LIKE wildcards in the namespace prefix", () => {
		const q = errorsByTypeQuery({ unexpectedIdentity: { namespacePrefix: "my_app%", markerLabels: [] } })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("NOT LIKE 'my\\\\_app\\\\%%'")
	})
})

describe("errorDetailTracesQuery", () => {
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
})

it("errorsFacetsQuery", () => {
	{
		// filters by error label and service version
		// The "Error Type" sidebar section shipped without a filter behind it:
		// the route passed `errorTypes` into a request schema that had no such
		// field, so decode dropped it and selecting a type changed nothing.
		const q = errorsFacetsQuery({ errorLabels: ["TypeError"], serviceVersions: ["1.4.2"] })
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect.soft(sql).toContain("ErrorLabel IN ('TypeError')")
		expect.soft(sql).toContain("ServiceVersion IN ('1.4.2')")
	}
	{
		// leaves each section's own dimension unfiltered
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

		expect.soft(serviceBranch).not.toContain("ServiceName IN ('api')")
		expect.soft(serviceBranch).toContain("DeploymentEnv IN ('prod')")
		expect.soft(envBranch).toContain("ServiceName IN ('api')")
		expect.soft(envBranch).not.toContain("DeploymentEnv IN ('prod')")
	}
	{
		// leaves a section's own EXCLUSIONS unfiltered too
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

		expect.soft(serviceBranch).not.toContain("ServiceName NOT IN ('noisy')")
		expect.soft(serviceBranch).toContain("DeploymentEnv NOT IN ('staging')")
		expect.soft(envBranch).toContain("ServiceName NOT IN ('noisy')")
		expect.soft(envBranch).not.toContain("DeploymentEnv NOT IN ('staging')")
	}
	{
		// emits NOT IN for every excluded dimension
		const q = errorsFacetsQuery({
			excludedServices: ["noisy"],
			excludedDeploymentEnvs: ["staging"],
			excludedErrorLabels: ["TimeoutError"],
			excludedServiceVersions: ["1.4.2"],
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect.soft(sql).toContain("ServiceName NOT IN ('noisy')")
		expect.soft(sql).toContain("DeploymentEnv NOT IN ('staging')")
		expect.soft(sql).toContain("ErrorLabel NOT IN ('TimeoutError')")
		expect.soft(sql).toContain("ServiceVersion NOT IN ('1.4.2')")
	}
})

describe("errorIssuesQuery", () => {
	it("uses the fingerprint-ordered table for constrained issue scans", () => {
		const q = errorIssuesQuery({ fingerprintHashes: ["123"] })
		const { sql } = compileUnsafe(q, baseParams)

		expect(sql).toContain("FROM error_events")
		expect(sql).not.toContain("FROM error_events_by_time")
		expect(sql).toContain("FingerprintHash IN (toUInt64('123'))")
	})
})

describe("errorTickFirstErrorMinuteQuery", () => {
	it("reads the org's earliest minute in the window from the minute rollup", () => {
		const { sql } = compileUnsafe(errorTickFirstErrorMinuteQuery(), baseParams)

		expect(sql).toContain("ORDER BY minute ASC")
		expect(sql).toContain("LIMIT 1")
	})
})

it("tracesFacetsQuery", () => {
	{
		// keeps the outer service filter out of the attribute trace-ID subquery so downstream spans match
		const q = tracesFacetsQuery({
			serviceName: "checkout",
			attributeFilterKey: "payment.provider",
			attributeFilterValue: "stripe",
			facet: "service",
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		const subqueryMatch = Str.match(/trace_list_mv\.TraceId IN \(([\s\S]*?)\)\s*GROUP BY/)(sql)
		expect.soft(Option.isSome(subqueryMatch)).toBe(true)
		if (Option.isSome(subqueryMatch)) {
			expect.soft(subqueryMatch.value[1]).not.toContain("ServiceName")
		}
		expect.soft(sql).toContain("trace_list_mv.ServiceName = 'checkout'")
	}
	{
		// keeps the non-service branch empty-value guard when facet-scoped
		const q = tracesFacetsQuery({ facet: "deploymentEnv" })
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect.soft(Arr.fromIterable(Str.matchAll(/UNION ALL/g)(sql))).toHaveLength(1)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the facet label proves which branch compiled
		expect.soft(sql).toContain("'deploymentEnv' AS facetType")
		// On both tiers.
		expect.soft(Arr.fromIterable(Str.matchAll(/DeploymentEnv != ''/g)(sql))).toHaveLength(2)
		expect.soft(sql).toContain("LIMIT 20")
	}
})

it("trace facets rollup routing", () => {
	// reads whole hours from trace_facets_hourly and the partial ends from trace_list_mv
	const filters = { serviceNames: ["api", "web"], hasError: true, deploymentEnvs: ["production"] }
	for (const sql of [
		compileUnionUnsafe(tracesFacetsQuery({ ...filters, facet: "spanName" }), baseParams).sql,
		compileUnsafe(tracesDurationStatsQuery(filters), baseParams).sql,
	]) {
		expect.soft(sql).toContain("FROM trace_facets_hourly")
		expect.soft(sql).toContain("FROM trace_list_mv")
		// Every filter reaches both tiers.
		expect.soft(Arr.fromIterable(Str.matchAll(/ServiceName IN \('api', 'web'\)/g)(sql))).toHaveLength(2)
		expect.soft(Arr.fromIterable(Str.matchAll(/HasError = 1/g)(sql))).toHaveLength(2)
		expect.soft(Arr.fromIterable(Str.matchAll(/DeploymentEnv = 'production'/g)(sql))).toHaveLength(2)
	}

	// reads only trace_list_mv, for the whole window, when the rollup cannot answer
	for (const opts of [
		{ rawOnly: true },
		{ minDurationMs: 100 },
		{ maxDurationMs: 100 },
		{ attributeFilterKey: "http.route", attributeFilterValue: "/users" },
		{ resourceFilterKey: "host.name", resourceFilterValue: "web-1" },
	]) {
		const facets = compileUnionUnsafe(tracesFacetsQuery(opts), baseParams).sql
		expect.soft(facets, JSON.stringify(opts)).not.toContain("trace_facets_hourly")
		expect.soft(facets, JSON.stringify(opts)).not.toContain("INTERVAL 1 HOUR")
		const filtered = "attributeFilterKey" in opts || "resourceFilterKey" in opts
		expect
			.soft(Arr.fromIterable(Str.matchAll(/FROM trace_list_mv/g)(facets)), JSON.stringify(opts))
			.toHaveLength(filtered ? 1 : 7)
	}
	const stats = compileUnsafe(tracesDurationStatsQuery({ rawOnly: true }), baseParams).sql
	expect.soft(stats).not.toContain("trace_facets_hourly")
	expect.soft(stats).not.toContain("INTERVAL 1 HOUR")
})

it("errorTickEnvironmentsQuery", () => {
	// groups DeploymentEnv and ServiceVersion per fingerprint over the half-open window
	const compiled = compileUnsafe(
		errorTickEnvironmentsQuery({ fingerprintHashes: ["123", "alert:synthetic"] }),
		baseParams,
	)
	expect.soft(compiled.sql).toContain("FROM error_events")
	expect.soft(compiled.sql).toContain("FingerprintHash IN (toUInt64('123'))")
	expect.soft(compiled.sql).not.toContain("alert:synthetic")
	expect.soft(compiled.sql).toContain("GROUP BY fingerprintHash, deploymentEnv")
	expect
		.soft(
			compiled.decodeRows([
				{ fingerprintHash: "123", deploymentEnv: "qa", serviceVersions: ["v2"], count: 3 },
			]),
		)
		.toBeDefined()

	// returns a false predicate when no warehouse fingerprints remain
	const { sql } = compileUnsafe(errorTickEnvironmentsQuery({ fingerprintHashes: [] }), baseParams)
	expect.soft(sql).toContain("1 = 0")
})
