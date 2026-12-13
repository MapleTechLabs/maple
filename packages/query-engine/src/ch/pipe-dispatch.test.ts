import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema, Array as Arr, String as Str } from "effect"
import { OrgId } from "@maple/primitives"
import { compilePipeQuery as lowerPipeQuery } from "./pipe-dispatch"
import { baselineWarehouseCapabilities, type WarehouseCapabilities } from "../capabilities"

/** Lower and compile in one step — the tests want a value, and a fixture that
 *  will not compile should fail the test loudly. */
const compilePipeQuery = (...args: Parameters<typeof lowerPipeQuery>) => {
	const lowered = lowerPipeQuery(...args)
	return lowered === undefined ? undefined : Effect.runSync(lowered)
}

/** How often `needle` occurs in `text`. */
const occurrences = (text: string, needle: string) => Str.split(needle)(text).length - 1

const asOrgId = Schema.decodeUnknownSync(OrgId)

const baseParams = () => ({
	org_id: asOrgId("test-org"),
	start_time: "2024-01-01 00:00:00",
	end_time: "2024-01-02 00:00:00",
})

describe("compilePipeQuery", () => {
	describe("attribute discovery honors service_name", () => {
		for (const pipe of ["span_attribute_keys", "resource_attribute_keys"]) {
			it(`${pipe} reads that service's spans, not the org-wide rollup`, () => {
				const scoped = compilePipeQuery(pipe, { ...baseParams(), service_name: "maple-ios" })!.sql
				expect(scoped).toContain("ServiceName = 'maple-ios'")
				expect(scoped).not.toContain("attribute_keys_hourly")
				const orgWide = compilePipeQuery(pipe, baseParams())!.sql
				expect(orgWide).toContain("attribute_keys_hourly")
			})
		}
	})

	it("span_search and list_traces filter by deployment_env", () => {
		for (const pipe of ["span_search", "list_traces"]) {
			const sql = compilePipeQuery(pipe, {
				...baseParams(),
				span_name: "x",
				deployment_env: "production",
			})!.sql
			expect(sql).toContain("'production'")
		}
	})

	it("service_apdex_time_series filters by deployment_env on every tier", () => {
		// Minute and hour rollups, then the raw entry-point spans (a sub-minute bucket,
		// or a threshold the rollups did not pre-count).
		for (const tier of [
			{ bucket_seconds: 300 },
			{ bucket_seconds: 3600 },
			{ bucket_seconds: 30 },
			{ bucket_seconds: 300, apdex_threshold_ms: 1000 },
		]) {
			const sql = compilePipeQuery("service_apdex_time_series", {
				...baseParams(),
				service_name: "checkout",
				deployment_env: "production",
				...tier,
			})!.sql
			expect(sql, JSON.stringify(tier)).toContain("DeploymentEnv IN ('production')")
		}
	})

	it("list_logs pages by offset", () => {
		const first = compilePipeQuery("list_logs", { ...baseParams(), limit: 30 })!.sql
		const second = compilePipeQuery("list_logs", { ...baseParams(), limit: 30, offset: 30 })!.sql
		expect(second).not.toBe(first)
		expect(second).toContain("OFFSET 30")
	})

	it("list_traces filters by http_method", () => {
		const sql = compilePipeQuery("list_traces", { ...baseParams(), http_method: "POST" })!.sql
		expect(sql).toContain("'POST'")
	})

	describe("list_traces filter arrays", () => {
		const bloom: WarehouseCapabilities = {
			...baselineWarehouseCapabilities(),
			features: new Set(["traces.attributes.bloom"]),
		}

		it("applies every entry-span filter, beside the single-filter params", () => {
			const sql = compilePipeQuery("list_traces", {
				...baseParams(),
				attribute_filter_key: "tenant",
				attribute_filter_value: "acme",
				attribute_filters: [
					{ key: "span.kind", value: "client", mode: "equals" },
					{ key: "tags", value: "blue", mode: "has" },
				],
				resource_attribute_filters: [{ key: "k8s.pod.name", value: "api-1", mode: "equals" }],
			})!.sql
			expect(sql).toContain("SpanAttributes['tenant'] = 'acme'")
			expect(sql).toContain("SpanKind = 'Client'")
			expect(sql).toContain("JSONExtractArrayRaw(SpanAttributes['tags'])")
			expect(sql).toContain("ResourceAttributes['k8s.pod.name'] = 'api-1'")
			// No any-span filter: still the two-stage read.
			expect(sql).toContain("minOrNull(ts)")
			expect(sql).not.toContain("TraceId IN (SELECT")
		})

		it("turns any-span filters into trace-id semi-joins behind one page read", () => {
			const sql = compilePipeQuery(
				"list_traces",
				{
					...baseParams(),
					service: "api",
					limit: 20,
					offset: 40,
					any_span_attribute_filters: [{ key: "user.id", value: "u1", mode: "equals" }],
					any_span_resource_filters: [
						{ key: "k8s.pod.name", value: "pay-1", mode: "equals", negated: true },
					],
				},
				bloom,
			)!.sql
			// The negated set is matched among the exact condition's traces, hence the second IN.
			expect(occurrences(sql, "TraceId IN (SELECT")).toBe(2)
			expect(occurrences(sql, "TraceId NOT IN (SELECT")).toBe(1)
			expect(sql).not.toContain("minOrNull(ts)")
			expect(sql).toContain(
				"(traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId, traces.SpanId) IN (SELECT service, bucket, traceId, spanId FROM (",
			)
			// The predicate keeps its index candidates, and a negated one is the positive set, excluded.
			expect(sql).toContain("has(mapKeys(SpanAttributes), 'user.id')")
			expect(sql).toContain("has(mapValues(ResourceAttributes), 'pay-1')")
			expect(sql).not.toContain("NOT (")
			// The entry span keeps the service filter; a matching span may be any service's.
			expect(occurrences(sql, "ServiceName = 'api'")).toBe(1)
			// The offset pages the keys; the seek returns exactly that page.
			expect(occurrences(sql, "OFFSET 40")).toBe(1)
			expect(occurrences(sql, "subtractHours(")).toBe(3)
		})

		it("matches kind, status and negated conditions among an exact condition's traces", () => {
			const anySpan = (filters: ReadonlyArray<Record<string, unknown>>) =>
				compilePipeQuery(
					"list_traces",
					{ ...baseParams(), any_span_attribute_filters: filters },
					bloom,
				)!.sql
			const kind = { key: "span.kind", value: "client", mode: "equals" }
			const noRetry = { key: "retry.count", mode: "exists", negated: true }
			const route = { key: "http.route", value: "/checkout", mode: "contains" }
			const user = { key: "tenant", value: "u1", mode: "equals" }
			const sets = (sql: string) => occurrences(sql, "TraceId IN (SELECT")

			// Nothing to narrow by: each set is read over the whole padded window.
			const alone = anySpan([kind, noRetry])
			expect(sets(alone)).toBe(1)
			expect(occurrences(alone, "subtractHours(")).toBe(2)

			// The exact condition narrows both, though a substring condition comes first:
			// three sets of their own, and the exact one again inside kind and inside the negation.
			const withExact = anySpan([kind, noRetry, route, user])
			expect(sets(withExact)).toBe(5)
			expect(occurrences(withExact, "has(mapValues(SpanAttributes), 'u1')")).toBe(3)
			expect(occurrences(withExact, "positionCaseInsensitive(SpanAttributes['http.route']")).toBe(1)

			// With no exact condition, the first positive attribute condition does.
			const withSubstring = anySpan([kind, route])
			expect(sets(withSubstring)).toBe(3)
			expect(occurrences(withSubstring, "positionCaseInsensitive(SpanAttributes['http.route']")).toBe(2)
		})

		it("gives a mode without an index prefilter the key candidate of exists", () => {
			const anySpan = (filter: Record<string, unknown>) =>
				compilePipeQuery(
					"list_traces",
					{ ...baseParams(), any_span_attribute_filters: [filter] },
					bloom,
				)!.sql
			for (const filter of [
				{ key: "http.route", value: "/checkout", mode: "contains" },
				{ key: "retry.count", value: "3", mode: "gte" },
				{ key: "tenant", values: ["a", "b"], mode: "in" },
			]) {
				expect(anySpan(filter), filter.mode).toContain(
					`has(mapKeys(SpanAttributes), '${filter.key}')`,
				)
			}
			// A span field is a column compare: no attribute key to look for.
			expect(anySpan({ key: "status.code", value: "error", mode: "equals" })).not.toContain("mapKeys")
		})

		it("refuses a malformed any-span filter list", () => {
			const lowered = lowerPipeQuery("list_traces", {
				...baseParams(),
				any_span_attribute_filters: [{ key: "user.id", mode: "nope" }],
			})
			expect(lowered).toBeDefined()
			const error = Effect.runSync(Effect.flip(lowered ?? Effect.void))
			expect(String(error)).toContain("any_span_attribute_filters")
		})

		it("holds the any-span cap at the pipe, and takes no OR group there", () => {
			const refusal = (params: Record<string, unknown>) =>
				String(
					Effect.runSync(
						Effect.flip(
							lowerPipeQuery("list_traces", { ...baseParams(), ...params }) ?? Effect.void,
						),
					),
				)
			const five = Arr.makeBy(5, (i) => ({ key: `k${i}`, value: "v", mode: "equals" }))
			expect(refusal({ any_span_attribute_filters: five })).toContain("at most 4 any-span filters")
			// The cap counts both scopes together.
			expect(
				refusal({
					any_span_attribute_filters: Arr.take(five, 3),
					any_span_resource_filters: Arr.take(five, 2),
				}),
			).toContain("at most 4 any-span filters")
			expect(
				refusal({
					any_span_attribute_filters: [
						{
							key: "a",
							value: "1",
							mode: "equals",
							or: [{ key: "b", value: "2", mode: "equals" }],
						},
					],
				}),
			).toContain("without OR groups")
		})
	})

	describe("top_operations", () => {
		const params = { ...baseParams(), service_name: "api", metric: "p95_duration" }

		it("reads the operation rollups, raw spans only at the window edges", () => {
			const sql = compilePipeQuery("top_operations", params)!.sql
			expect(sql).toContain("FROM service_operations_hourly")
			expect(sql).toContain("FROM service_operations_minutely")
			expect(sql).toContain("ServiceName = 'api'")
		})

		it("reads raw spans for apdex, which needs each span's duration", () => {
			const sql = compilePipeQuery("top_operations", { ...params, metric: "apdex" })!.sql
			expect(sql).not.toContain("service_operations_")
			expect(sql).toContain("FROM traces")
		})

		it("reads raw spans when asked to, or for an empty service the edge branch would not filter", () => {
			for (const extra of [{ raw_only: "1" }, { service_name: "" }]) {
				const sql = compilePipeQuery("top_operations", { ...params, ...extra })!.sql
				expect(sql).not.toContain("service_operations_")
			}
		})

		it("reads raw spans on a cluster the probe found without the rollups", () => {
			const capabilities = {
				...baselineWarehouseCapabilities(),
				absentTables: new Set(["service_operations_minutely", "service_operations_hourly"]),
			}
			const sql = compilePipeQuery("top_operations", params, capabilities)!.sql
			expect(sql).not.toContain("service_operations_")
			expect(sql).toContain("FROM traces")
		})
	})

	it("span_hierarchy reads one sentinel span past the cap, so its reader can tell truncation", () => {
		const sql = compilePipeQuery("span_hierarchy", { ...baseParams(), trace_id: "abc" })!.sql
		expect(sql).toContain("LIMIT 5001")
	})

	it("returns undefined for unknown pipes", () => {
		const result = compilePipeQuery("nonexistent_pipe", baseParams())
		expect(result).toBeUndefined()
	})

	// `errorsOnly` is tri-state downstream: `false` means "only NON-errored
	// spans", not "no filter". Coercing an absent `errors_only` to `false` put
	// `StatusCode != 'Error'` in the WHERE, which made `errorRate` structurally 0
	// and understated every count for `maple timeseries` / `maple breakdown` and
	// the digest service.
	for (const pipe of ["custom_traces_timeseries", "custom_traces_breakdown"]) {
		describe(`${pipe} errors_only`, () => {
			it("applies no status filter when errors_only is absent", () => {
				const sql = compilePipeQuery(pipe, baseParams())!.sql
				expect(sql).not.toContain("StatusCode != 'Error'")
				expect(sql).not.toContain("AND StatusCode = 'Error'")
			})

			it("keeps only errored spans when errors_only is set", () => {
				const sql = compilePipeQuery(pipe, { ...baseParams(), errors_only: "1" })!.sql
				expect(sql).toContain("AND traces.StatusCode = 'Error'")
			})

			it("treats a falsy errors_only value as absent", () => {
				for (const raw of ["0", "false", ""]) {
					const sql = compilePipeQuery(pipe, { ...baseParams(), errors_only: raw })!.sql
					expect(sql).not.toContain("StatusCode != 'Error'")
					expect(sql).not.toContain("AND StatusCode = 'Error'")
				}
			})
		})
	}

	// `has_error` feeds the tri-state filter. An absent flag must stay absent: lowering
	// it to `false` once hid every errored trace from `maple traces` and `search_traces`.
	for (const pipe of ["list_traces", "span_search"]) {
		describe(`${pipe} has_error`, () => {
			const sqlFor = (hasError?: unknown) =>
				compilePipeQuery(
					pipe,
					hasError === undefined ? baseParams() : { ...baseParams(), has_error: hasError },
				)?.sql ?? ""
			const statusFilters = (sql: string) =>
				Arr.fromIterable(Str.matchAll(/StatusCode (=|!=) 'Error'/g)(sql))

			it("applies no status filter when has_error is absent", () => {
				const sql = sqlFor()
				expect(sql).toContain("OrgId = 'test-org'")
				expect(sql).not.toContain("StatusCode != 'Error'")
			})

			it("keeps only errored spans when has_error is set", () => {
				const baseline = statusFilters(sqlFor()).length
				for (const raw of [true, "1", "true"]) {
					const sql = sqlFor(raw)
					expect(sql).not.toContain("StatusCode != 'Error'")
					expect(statusFilters(sql).length).toBeGreaterThan(baseline)
				}
			})

			it("treats an empty has_error value as absent", () => {
				expect(sqlFor("")).toBe(sqlFor())
			})

			it("keeps only non-errored spans when has_error is false", () => {
				for (const raw of [false, "0", "false"]) {
					expect(sqlFor(raw)).toContain("StatusCode != 'Error'")
				}
			})
		})
	}

	it("list_traces narrows to one trace through trace_index when trace_id is set", () => {
		const sql = compilePipeQuery("list_traces", { ...baseParams(), trace_id: "abc123" })!.sql
		expect(sql).toContain("TraceId = 'abc123'")
		expect(sql).toContain("trace_index")
		expect(compilePipeQuery("list_traces", baseParams())!.sql).not.toContain("trace_index")
	})

	it("metric_attribute_values reads metric-scoped values for the given key", () => {
		const result = compilePipeQuery("metric_attribute_values", {
			...baseParams(),
			attribute_key: "group",
			limit: 50,
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("attribute_values_hourly")
		expect(result!.sql).toContain("'metric'")
		expect(result!.sql).toContain("group")
	})

	it("metric_attribute_keys routes to the raw table when metric_name + metric_type are set", () => {
		const result = compilePipeQuery("metric_attribute_keys", {
			...baseParams(),
			metric_name: "http.server.duration",
			metric_type: "gauge",
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("metrics_gauge")
		expect(result!.sql).toContain("arrayJoin(mapKeys(metrics_gauge.Attributes))")
		expect(result!.sql).toContain("MetricName = 'http.server.duration'")
	})

	it("metric_attribute_keys ignores an invalid metric_type and stays on the rollup", () => {
		const result = compilePipeQuery("metric_attribute_keys", {
			...baseParams(),
			metric_name: "http.server.duration",
			metric_type: "not-a-type",
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("attribute_keys_hourly")
	})

	it("metric_attribute_values routes to the raw table when metric_name + metric_type are set", () => {
		const result = compilePipeQuery("metric_attribute_values", {
			...baseParams(),
			attribute_key: "group",
			metric_name: "http.server.duration",
			metric_type: "sum",
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("metrics_sum")
		expect(result!.sql).toContain("Attributes['group']")
		expect(result!.sql).toContain("MetricName = 'http.server.duration'")
	})

	describe("logs free-text search param", () => {
		// The dispatch reads `str("search")` for both list_logs and logs_count;
		// callers must emit `search` (not `body_search`) or the filter is dropped.
		for (const pipe of ["list_logs", "logs_count"] as const) {
			it(`${pipe} applies a Body ILIKE filter from the search param`, () => {
				const result = compilePipeQuery(pipe, { ...baseParams(), search: "boom" })
				expect(result).toBeDefined()
				expect(result!.sql).toContain("Body ILIKE '%boom%'")
			})

			it(`${pipe} ignores the stale body_search key`, () => {
				const result = compilePipeQuery(pipe, { ...baseParams(), body_search: "boom" })
				expect(result).toBeDefined()
				expect(result!.sql).not.toContain("Body ILIKE")
			})
		}
	})

	// The page and its count must read the same rows: a filter one pipe drops makes the total a lie.
	describe("logs pipes share one filter set", () => {
		const LOG_PIPES = ["list_logs", "list_log_pattern_samples", "logs_count"] as const

		for (const pipe of LOG_PIPES) {
			it(`${pipe} filters by min_severity`, () => {
				const sql = compilePipeQuery(pipe, { ...baseParams(), min_severity: 13 })!.sql
				expect(sql).toContain("SeverityNumber >= 13")
			})

			it(`${pipe} filters by log and resource attributes`, () => {
				const sql = compilePipeQuery(pipe, {
					...baseParams(),
					attribute_filters: [{ key: "http.route", value: "/checkout", mode: "equals" }],
					resource_attribute_filters: [{ key: "k8s.pod.name", value: "api-7d9", mode: "equals" }],
				})!.sql
				expect(sql).toContain("LogAttributes['http.route'] = '/checkout'")
				expect(sql).toContain("ResourceAttributes['k8s.pod.name'] = 'api-7d9'")
			})

			it.effect(`${pipe} rejects a malformed attribute filter list`, () =>
				Effect.gen(function* () {
					const failure = yield* Effect.flip(
						lowerPipeQuery(pipe, { ...baseParams(), attribute_filters: [{ value: "x" }] })!,
					)
					expect(failure.code).toBe("InvalidLiteral")
				}),
			)
		}

		it.effect("logs_count rejects a min_severity that is not an integer", () =>
			Effect.gen(function* () {
				const failure = yield* Effect.flip(
					lowerPipeQuery("logs_count", { ...baseParams(), min_severity: "WARN" })!,
				)
				expect(failure.code).toBe("InvalidLiteral")
			}),
		)
	})

	it.effect("list_traces rejects an unparseable cursor instead of restarting at page one", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				lowerPipeQuery("list_traces", { ...baseParams(), cursor: "2026-02-30 10:00:00" })!,
			)
			expect(error._tag).toBe("@maple-dev/effect-orm/QueryBuilderError")
			const paged = compilePipeQuery("list_traces", { ...baseParams(), cursor: "2026-01-01 10:00:00" })
			expect(paged!.sql).toContain("2026-01-01 10:00:00")
		}),
	)

	// Two root spans 400ns apart share a millisecond. A cursor truncated to ms
	// would compare `< '...10:00:00.123'` and skip the second one on the next page.
	it("list_traces keeps a wire cursor's nanoseconds", () => {
		const paged = compilePipeQuery("list_traces", {
			...baseParams(),
			cursor: "2026-01-01 10:00:00.123456789",
		})
		expect(paged!.sql).toContain("Timestamp < '2026-01-01 10:00:00.123456789'")
	})

	it("injects start_time and end_time into SQL", () => {
		const result = compilePipeQuery("list_traces", baseParams())
		expect(result!.sql).toContain("2024-01-01 00:00:00")
		expect(result!.sql).toContain("2024-01-02 00:00:00")
	})

	// An absent required param fails the compile: any stand-in value would be an
	// ordinary string, and `""` reads as "no filter" and returns every service.
	it.effect("fails an absent required param before compiling", () =>
		Effect.gen(function* () {
			const failure = yield* Effect.flip(lowerPipeQuery("service_releases_timeline", baseParams())!)
			expect(failure.code).toBe("UnresolvedParam")
			expect(failure.message).toContain("service_name")
		}),
	)

	// `list_traces` derives its row schema from the SELECT, so `decodeRows`
	// validates rather than casting: a row missing a selected column is a decode
	// failure here instead of an `undefined` read three layers downstream.
	it.effect("decodeRows rejects a row missing a selected column", () =>
		Effect.gen(function* () {
			const result = compilePipeQuery("list_traces", baseParams())
			expect(result!.rowSchemaSource).not.toBe("none")
			const failure = yield* Effect.flip(result!.decodeRows([{ traceId: "abc" }]))
			expect(failure.rowIndex).toBe(0)
		}),
	)

	describe("compare pipes (UNION ALL with period discriminator)", () => {
		const compareParams = () => ({
			org_id: asOrgId("test-org"),
			current_start_time: "2024-01-08 00:00:00",
			current_end_time: "2024-01-15 00:00:00",
			previous_start_time: "2024-01-01 00:00:00",
			previous_end_time: "2024-01-08 00:00:00",
		})

		it("service_overview_compare wraps both windows into one SQL", () => {
			const result = compilePipeQuery("service_overview_compare", compareParams())
			expect(result).toBeDefined()
			const sql = result!.sql
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- the period label routes each row to its window
			expect(sql).toContain("'current' AS period")
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- the period label routes each row to its window
			expect(sql).toContain("'previous' AS period")
			expect(sql).toContain("2024-01-08 00:00:00")
			expect(sql).toContain("2024-01-15 00:00:00")
			expect(sql).toContain("2024-01-01 00:00:00")
			expect(sql).toContain("test-org")
		})

		it("get_service_usage_compare wraps both windows into one SQL", () => {
			const result = compilePipeQuery("get_service_usage_compare", compareParams())
			expect(result).toBeDefined()
			const sql = result!.sql
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- the period label routes each row to its window
			expect(sql).toContain("'current' AS period")
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- the period label routes each row to its window
			expect(sql).toContain("'previous' AS period")
			expect(sql).toContain("2024-01-08 00:00:00")
			expect(sql).toContain("2024-01-01 00:00:00")
			expect(sql).toContain("test-org")
		})

		it("service_overview_compare honors environments and commit_shas filters", () => {
			const result = compilePipeQuery("service_overview_compare", {
				...compareParams(),
				environments: "prod,staging",
				commit_shas: "abc123,def456",
			})
			expect(result).toBeDefined()
			expect(result!.sql).toContain("prod")
			expect(result!.sql).toContain("staging")
			expect(result!.sql).toContain("abc123")
			expect(result!.sql).toContain("def456")
		})

		it("get_service_usage_compare honors service filter", () => {
			const result = compilePipeQuery("get_service_usage_compare", {
				...compareParams(),
				service: "api-gateway",
			})
			expect(result).toBeDefined()
			expect(result!.sql).toContain("api-gateway")
		})
	})
})

describe("buildAttributeFiltersFromParams", () => {
	it("parses attribute filters with numbered suffixes", () => {
		const result = compilePipeQuery("custom_traces_timeseries", {
			...baseParams(),
			attribute_filter_key: "http.method",
			attribute_filter_value: "GET",
			attribute_filter_key_2: "http.status_code",
			attribute_filter_value_2: "200",
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("http.method")
		expect(result!.sql).toContain("'GET'")
		expect(result!.sql).toContain("http.status_code")
		expect(result!.sql).toContain("200")
	})

	it("parses resource filters with numbered suffixes", () => {
		const result = compilePipeQuery("custom_traces_timeseries", {
			...baseParams(),
			resource_filter_key: "service.name",
			resource_filter_value: "api",
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("service.name")
	})

	it("returns no filters when no filter keys present", () => {
		const { sql } = compilePipeQuery("custom_traces_timeseries", baseParams())!
		expect(sql).not.toContain("SpanAttributes[")
		expect(sql).not.toContain("ResourceAttributes[")
	})

	it("handles exists mode filters", () => {
		const result = compilePipeQuery("custom_traces_timeseries", {
			...baseParams(),
			attribute_filter_key: "http.method",
			attribute_filter_exists: "1",
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("http.method")
	})

	it("honours attribute_filter_exists on list_traces instead of empty-string equality", () => {
		const result = compilePipeQuery("list_traces", {
			...baseParams(),
			attribute_filter_key: "error.type",
			attribute_filter_exists: true,
		})
		expect(result).toBeDefined()
		expect(result!.sql).toContain("mapContains(SpanAttributes, 'error.type')")
		expect(result!.sql).not.toContain("SpanAttributes['error.type'] = ''")
	})
})

describe("pipe parameter validation and bounds", () => {
	it.effect("rejects negative, zero, NaN, and non-integer limit/offset/bucket_seconds", () =>
		Effect.gen(function* () {
			for (const bad of [
				{ pipe: "list_traces", extra: { limit: -1 } },
				{ pipe: "list_traces", extra: { limit: 0 } },
				{ pipe: "list_traces", extra: { limit: "abc" } },
				{ pipe: "list_traces", extra: { limit: 1.5 } },
				{ pipe: "list_logs", extra: { offset: -5 } },
				{ pipe: "list_logs", extra: { offset: Number.NaN } },
				{ pipe: "custom_traces_timeseries", extra: { bucket_seconds: 0 } },
				{ pipe: "custom_traces_timeseries", extra: { bucket_seconds: -60 } },
				{ pipe: "custom_traces_timeseries", extra: { bucket_seconds: 2.5 } },
			]) {
				const error = yield* Effect.flip(lowerPipeQuery(bad.pipe, { ...baseParams(), ...bad.extra })!)
				expect(error._tag).toBe("@maple-dev/effect-orm/QueryBuilderError")
				expect(error.code).toBe("InvalidLiteral")
			}
		}),
	)

	it("clamps excessive limit values", () => {
		const sql = compilePipeQuery("list_logs", {
			...baseParams(),
			limit: 999_999,
			offset: 100_000,
		})!.sql
		expect(sql).toContain("LIMIT 10000")
		expect(sql).toContain("OFFSET 100000")
	})

	it.effect("rejects offset exceeding MAX_PIPE_OFFSET instead of silently clamping", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				lowerPipeQuery("list_logs", {
					...baseParams(),
					offset: 100_001,
				})!,
			)
			expect(error._tag).toBe("@maple-dev/effect-orm/QueryBuilderError")
			expect(error.code).toBe("InvalidLiteral")
			expect(error.message).toContain("offset")
		}),
	)

	it.effect("rejects malformed attribute_filters and resource_attribute_filters cleanly", () =>
		Effect.gen(function* () {
			for (const bad of [
				{ attribute_filters: [null] },
				{ attribute_filters: [123] },
				{ attribute_filters: [{ mode: "equals" }] },
				{ attribute_filters: "not-an-array" },
				{ resource_attribute_filters: [{ key: "k", mode: "bogus" }] },
			]) {
				const error = yield* Effect.flip(lowerPipeQuery("span_search", { ...baseParams(), ...bad })!)
				expect(error._tag).toBe("@maple-dev/effect-orm/QueryBuilderError")
				expect(error.code).toBe("InvalidLiteral")
			}
		}),
	)

	it("defaults omitted start_time/end_time to a bounded 24-hour window", () => {
		const sql = compilePipeQuery("list_logs", { org_id: asOrgId("test-org") })!.sql
		expect(sql).not.toContain("2023-01-01")
		expect(sql).not.toContain("2099-12-31")
	})

	it.effect(
		"rejects stale or future start_time without end_time, and accepts recent starts ending at now",
		() =>
			Effect.gen(function* () {
				const nowMs = DateTime.nowUnsafe().epochMilliseconds
				const pad = (n: number) => Str.padStart(2, "0")(String(n))
				const fmt = (ms: number) => {
					const d = DateTime.toDateUtc(DateTime.makeUnsafe(ms))
					return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
				}
				const nowMinute = Str.slice(0, 16)(fmt(nowMs))

				// Start >90 days ago with no end_time: must fail validation instead of silently truncating.
				const oldStart = fmt(nowMs - 91 * 24 * 3_600_000)
				const staleError = yield* Effect.flip(
					lowerPipeQuery("list_logs", {
						org_id: asOrgId("test-org"),
						start_time: oldStart,
					})!,
				)
				expect(staleError._tag).toBe("@maple-dev/effect-orm/QueryBuilderError")
				expect(staleError.code).toBe("InvalidLiteral")
				expect(staleError.message).toContain("start_time")

				// Far-future start_time (>60s skew) with no end_time: must fail validation.
				const futureStart = fmt(nowMs + 3_600_000)
				const futureError = yield* Effect.flip(
					lowerPipeQuery("list_logs", {
						org_id: asOrgId("test-org"),
						start_time: futureStart,
					})!,
				)
				expect(futureError._tag).toBe("@maple-dev/effect-orm/QueryBuilderError")
				expect(futureError.code).toBe("InvalidLiteral")
				expect(futureError.message).toContain("start_time")

				// Multi-day start within 90 days (e.g. 3 days ago) and slight forward clock skew (5s):
				// both preserve caller's exact start_time and end at max(now, start_time).
				const threeDaysAgo = fmt(nowMs - 3 * 24 * 3_600_000)
				const threeDaySql = compilePipeQuery("list_logs", {
					org_id: asOrgId("test-org"),
					start_time: threeDaysAgo,
				})!.sql
				expect(threeDaySql).toContain(threeDaysAgo)
				expect(threeDaySql).toContain(nowMinute)

				const skewedStart = fmt(nowMs + 5_000)
				const skewedSql = compilePipeQuery("list_logs", {
					org_id: asOrgId("test-org"),
					start_time: skewedStart,
				})!.sql
				expect(skewedSql).toContain(skewedStart)
			}),
	)

	it.effect("rejects unparseable start_time or end_time across both-defined and end-only windows", () =>
		Effect.gen(function* () {
			const badBoth = yield* Effect.flip(
				lowerPipeQuery("list_logs", {
					org_id: asOrgId("test-org"),
					start_time: "not-a-timestamp",
					end_time: "2024-01-02 00:00:00",
				})!,
			)
			expect(badBoth.code).toBe("InvalidLiteral")
			expect(badBoth.message).toContain("start_time")

			const badEndBoth = yield* Effect.flip(
				lowerPipeQuery("list_logs", {
					org_id: asOrgId("test-org"),
					start_time: "2024-01-01 00:00:00",
					end_time: "xyz",
				})!,
			)
			expect(badEndBoth.code).toBe("InvalidLiteral")
			expect(badEndBoth.message).toContain("end_time")

			const badEndOnly = yield* Effect.flip(
				lowerPipeQuery("list_logs", {
					org_id: asOrgId("test-org"),
					end_time: "xyz",
				})!,
			)
			expect(badEndOnly.code).toBe("InvalidLiteral")
			expect(badEndOnly.message).toContain("end_time")
		}),
	)

	it("wires service_name into every tier of service_overview and service_overview_compare", () => {
		const overview = compilePipeQuery("service_overview", {
			...baseParams(),
			service_name: "checkout",
		})!.sql
		// Both raw edge (service_overview_spans) and hourly interior (service_overview_hourly).
		expect(Arr.fromIterable(Str.matchAll(/ServiceName = 'checkout'/g)(overview))).toHaveLength(2)

		const compare = compilePipeQuery("service_overview_compare", {
			...baseParams(),
			service_name: "checkout",
			current_start_time: "2024-01-02 00:00:00",
			current_end_time: "2024-01-03 00:00:00",
			previous_start_time: "2024-01-01 00:00:00",
			previous_end_time: "2024-01-02 00:00:00",
		})!.sql
		// Two periods × two tiers = 4 occurrences of ServiceName = 'checkout'.
		expect(Arr.fromIterable(Str.matchAll(/ServiceName = 'checkout'/g)(compare))).toHaveLength(4)
	})

	it("service_overview reads service_namespace as one namespace and namespaces as a list", () => {
		const one = compilePipeQuery("service_overview", {
			...baseParams(),
			service_namespace: "payments,shop",
		})!.sql
		expect(one).toContain("'payments,shop'")
		expect(one).not.toContain("'payments'")
		const list = compilePipeQuery("service_overview", {
			...baseParams(),
			namespaces: "payments,shop",
		})!.sql
		expect(list).toContain("'payments'")
		expect(list).toContain("'shop'")
		// A lone comma is a namespace nobody has, not "no filter".
		const comma = compilePipeQuery("service_overview", { ...baseParams(), service_namespace: "," })!.sql
		expect(comma).toContain("','")
	})

	it("compiles list_log_pattern_samples with lightweight projection (no MD5 or attribute maps)", () => {
		const compiled = compilePipeQuery("list_log_pattern_samples", {
			...baseParams(),
			service: "api",
			order: "asc",
			limit: 500,
		})!
		expect(compiled.sql).not.toContain("MD5(")
		expect(compiled.sql).not.toContain("LogAttributes")
		expect(compiled.sql).not.toContain("ResourceAttributes")
		expect(compiled.sql).toContain("ORDER BY timestamp ASC")
		expect(compiled.sql).toContain("LIMIT 500")
		expect(
			Effect.runSync(
				compiled.decodeRows([
					{
						timestamp: "2024-01-01 12:00:00.000",
						severityText: "ERROR",
						severityNumber: 17,
						serviceName: "api",
						body: "connection reset",
					},
				]),
			),
		).toHaveLength(1)
	})

	it("gates custom_traces_timeseries minutely rollup on service_overview_minutely capability", () => {
		const withMinutely = compilePipeQuery("custom_traces_timeseries", {
			...baseParams(),
			root_only: "1",
			bucket_seconds: 3600,
		})!.sql
		expect(withMinutely).toContain("service_overview_minutely")
		expect(withMinutely).toContain("service_overview_hourly")

		const withoutMinutelyCaps = {
			...baselineWarehouseCapabilities(),
			absentTables: new Set(["service_overview_minutely"]),
		}
		const hourlyFallback = Effect.runSync(
			lowerPipeQuery(
				"custom_traces_timeseries",
				{ ...baseParams(), root_only: "1", bucket_seconds: 3600 },
				withoutMinutelyCaps,
			)!,
		).sql
		expect(hourlyFallback).not.toContain("service_overview_minutely")
		expect(hourlyFallback).toContain("service_overview_hourly")

		const subHourFallback = Effect.runSync(
			lowerPipeQuery(
				"custom_traces_timeseries",
				{ ...baseParams(), root_only: "1", bucket_seconds: 300 },
				withoutMinutelyCaps,
			)!,
		).sql
		expect(subHourFallback).not.toContain("service_overview_minutely")
		expect(subHourFallback).not.toContain("service_overview_hourly")
		expect(subHourFallback).toContain("FROM service_overview_spans")
	})
})
