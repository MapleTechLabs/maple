import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Array as Arr, Record as Rec } from "effect"
import { compile, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"

import { releasesListQuery, serviceDeploymentsQuery } from "./releases"
import {
	routeUsageQuery,
	serviceOperationsTimeseriesQuery,
	serviceOperationsTimeseriesRawQuery,
} from "./service-operations"
import { dbQueryVolumeQuery, serviceDbQueryTimeseriesSQL, serviceDbTopQueriesSQL } from "./service-map"

import { serviceApdexTimeseriesQuery, serviceOverviewQuery, serviceReleasesTimelineQuery } from "./services"

// Rows reach callers through `decodeRows`. A query whose row schema is not
// derived passes rows through untouched, and its rollup timestamps would stay
// strings behind a `DateTime.Utc` type.

const orgId = OrgId.make("org_1")
const params = {
	orgId,
	startTime: "2026-10-07 10:00:00",
	endTime: "2026-10-07 14:00:00",
	bucketSeconds: 3600,
	serviceName: "api",
	deploymentEnv: "production",
}
const WIRE = "2026-10-07 11:00:00"
const ISO = "2026-10-07T11:00:00.000Z"

/** Decodes one row with every listed field set to the wire timestamp. */
const decodeTimes = <Row>(compiled: CompiledQuery<Row>, fields: ReadonlyArray<keyof Row & string>) =>
	Effect.gen(function* () {
		expect(compiled.rowSchemaSource).not.toBe("none")
		const [row] = yield* compiled.decodeRows([sampleRow(fields)])
		return row
	})

const sampleRow = (fields: ReadonlyArray<string>): Record<string, unknown> => ({
	...Rec.fromEntries(Arr.map(fields, (field) => [field, WIRE])),
	serviceName: "api",
	serviceNamespace: "",
	environment: "production",
	deploymentEnv: "production",
	commitSha: "abc",
	spanName: "GET /",
	metricName: "m",
	metricType: "sum",
	metricDescription: "",
	metricUnit: "",
	isMonotonic: 1,
	dbSystem: "postgresql",
	dbNamespace: "",
	queryKey: "k",
	queryLabel: "SELECT",
	sampleStatement: "",
	sampleService: "api",
	count: 1,
	spanCount: 1,
	errorCount: 0,
	totalCount: 1,
	satisfiedCount: 1,
	toleratingCount: 0,
	apdexScore: 1,
	queryCount: 1,
	estimatedQueryCount: 1,
	estimatedSpanCount: 1,
	estimatedErrorCount: 0,
	errorRate: 0,
	avgDurationMs: 1,
	p50DurationMs: 1,
	p95DurationMs: 1,
	p50LatencyMs: 1,
	p95LatencyMs: 1,
	p99LatencyMs: 1,
	apdexSatisfiedCount: 1,
	apdexToleratingCount: 0,
	serviceCount: 1,
	dataPointCount: 1,
	minutesWithData: 1,
	requestCount: 1,
	p95Ms: 1,
	errorLogCount: 0,
	warnLogCount: 0,
	throughput: 1,
	commits: [["abc", 1, 0, WIRE]],
})

const iso = (value: DateTime.Utc) => DateTime.formatIso(value)

describe("rollup timestamps decode to DateTime.Utc", () => {
	it.effect("services", () =>
		Effect.gen(function* () {
			const overview = yield* decodeTimes(yield* compile(serviceOverviewQuery({}), params), [
				"firstSeen",
			])
			assert.isDefined(overview)
			expect(iso(overview.firstSeen)).toBe(ISO)
			expect(iso(Arr.getUnsafe(overview.commits, 0)[3])).toBe(ISO)
			for (const bucketSeconds of [30, 300, 3600]) {
				const p = { ...params, bucketSeconds }
				const apdex = yield* decodeTimes(
					yield* compile(serviceApdexTimeseriesQuery({ serviceName: "api", bucketSeconds }), p),
					["bucket"],
				)
				assert.isDefined(apdex)
				expect(iso(apdex.bucket)).toBe(ISO)
				const releases = yield* decodeTimes(
					yield* compile(serviceReleasesTimelineQuery({ serviceName: "api", bucketSeconds }), p),
					["bucket"],
				)
				assert.isDefined(releases)
				expect(iso(releases.bucket)).toBe(ISO)
			}
		}),
	)

	it.effect("releases", () =>
		Effect.gen(function* () {
			const list = yield* decodeTimes(yield* compile(releasesListQuery(), params), ["firstSeen"])
			assert.isDefined(list)
			expect(iso(list.firstSeen)).toBe(ISO)
			const deployments = yield* decodeTimes(
				yield* compile(serviceDeploymentsQuery({ minutePrecision: true }), params),
				["firstSeen", "lastSeen"],
			)
			assert.isDefined(deployments)
			expect(iso(deployments.lastSeen)).toBe(ISO)
		}),
	)

	it.effect("service operations and routes", () =>
		Effect.gen(function* () {
			const opts = { serviceName: "api", spanNames: ["GET /"], bucketSeconds: 3600 }
			const spliced = yield* decodeTimes(
				yield* compile(serviceOperationsTimeseriesQuery(opts), params),
				["bucket"],
			)
			assert.isDefined(spliced)
			expect(iso(spliced.bucket)).toBe(ISO)
			const raw = yield* decodeTimes(
				yield* compile(serviceOperationsTimeseriesRawQuery(opts), params),
				["bucket"],
			)
			assert.isDefined(raw)
			expect(iso(raw.bucket)).toBe(ISO)
			const routes = yield* decodeTimes(yield* compile(routeUsageQuery({}), params), [
				"firstSeen",
				"lastSeen",
			])
			assert.isDefined(routes)
			expect(iso(routes.firstSeen)).toBe(ISO)
		}),
	)

	it.effect("service map database drill-downs", () =>
		Effect.gen(function* () {
			for (const bucketSeconds of [300, 3600]) {
				const ts = yield* decodeTimes(
					yield* serviceDbQueryTimeseriesSQL({ ...params, dbSystem: "postgresql", bucketSeconds }),
					["bucket"],
				)
				assert.isDefined(ts)
				expect(iso(ts.bucket)).toBe(ISO)
			}
			const top = yield* decodeTimes(
				yield* serviceDbTopQueriesSQL({ ...params, dbSystem: "postgresql" }),
				["lastSeen"],
			)
			assert.isDefined(top)
			expect(iso(top.lastSeen)).toBe(ISO)
			const volume = yield* decodeTimes(yield* compile(dbQueryVolumeQuery({}), params), ["lastSeen"])
			assert.isDefined(volume)
			expect(iso(volume.lastSeen)).toBe(ISO)
		}),
	)
})
