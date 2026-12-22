import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { OrgId } from "@maple/primitives"
import { compilePipeQuery as lowerPipeQuery } from "./pipe-dispatch"
import { baselineWarehouseCapabilities, type WarehouseCapabilities } from "../capabilities"

/** Lower and compile in one step — the tests want a value, and a fixture that
 *  will not compile should fail the test loudly. */
const compilePipeQuery = (...args: Parameters<typeof lowerPipeQuery>) => {
	const lowered = lowerPipeQuery(...args)
	return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(lowered), Effect.runSync))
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
		it("scopes attribute keys to the service", () => {
			for (const pipe of ["span_attribute_keys", "resource_attribute_keys"]) {
				const scoped = compilePipeQuery(pipe, { ...baseParams(), service_name: "maple-ios" })!.sql
				expect
					.soft(scoped, `${pipe} reads that service's spans, not the org-wide rollup`)
					.toContain("ServiceName = 'maple-ios'")
				expect
					.soft(scoped, `${pipe} reads that service's spans, not the org-wide rollup`)
					.not.toContain("attribute_keys_hourly")
				const orgWide = compilePipeQuery(pipe, baseParams())!.sql
				expect
					.soft(orgWide, `${pipe} reads that service's spans, not the org-wide rollup`)
					.toContain("attribute_keys_hourly")
			}
		})
	})

	it("reads one service's edges both ways, so the row limit is not spent on the rest of the org", () => {
		const scoped = compilePipeQuery("service_dependencies", {
			...baseParams(),
			service_name: "cron",
		})!.sql
		expect.soft(scoped).toContain("SourceService = 'cron'")
		expect.soft(scoped).toContain("TargetService = 'cron'")
		expect.soft(compilePipeQuery("service_dependencies", baseParams())!.sql).not.toContain("'cron'")
	})

	describe("list_traces filter arrays", () => {
		const bloom: WarehouseCapabilities = {
			...baselineWarehouseCapabilities(),
			features: new Set(["traces.attributes.bloom"]),
		}

		it("applies every entry-span filter, beside the single-filter params", () => {
			{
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
				expect.soft(sql).toContain("SpanAttributes['tenant'] = 'acme'")
				expect.soft(sql).toContain("SpanKind = 'Client'")
				expect.soft(sql).toContain("JSONExtractArrayRaw(SpanAttributes['tags'])")
				expect.soft(sql).toContain("ResourceAttributes['k8s.pod.name'] = 'api-1'")
				// No any-span filter: still the two-stage read.
				expect.soft(sql).toContain("minOrNull(ts)")
				expect.soft(sql).not.toContain("TraceId IN (SELECT")
			}
			{
				// turns any-span filters into trace-id semi-joins behind one page read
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
				expect.soft(occurrences(sql, "TraceId IN (SELECT")).toBe(2)
				expect.soft(occurrences(sql, "TraceId NOT IN (SELECT")).toBe(1)
				expect.soft(sql).not.toContain("minOrNull(ts)")
				expect
					.soft(sql)
					.toContain(
						"(traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId, traces.SpanId) IN (SELECT service, bucket, traceId, spanId FROM (",
					)
				// The predicate keeps its index candidates, and a negated one is the positive set, excluded.
				expect.soft(sql).toContain("has(mapKeys(SpanAttributes), 'user.id')")
				expect.soft(sql).toContain("has(mapValues(ResourceAttributes), 'pay-1')")
				expect.soft(sql).not.toContain("NOT (")
				// The entry span keeps the service filter; a matching span may be any service's.
				expect.soft(occurrences(sql, "ServiceName = 'api'")).toBe(1)
				// The offset pages the keys; the seek returns exactly that page.
				expect.soft(occurrences(sql, "OFFSET 40")).toBe(1)
				expect.soft(occurrences(sql, "subtractHours(")).toBe(3)
			}
			{
				// matches kind, status and negated conditions among an exact condition's traces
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
				expect.soft(sets(alone)).toBe(1)
				expect.soft(occurrences(alone, "subtractHours(")).toBe(2)

				// The exact condition narrows both, though a substring condition comes first:
				// three sets of their own, and the exact one again inside kind and inside the negation.
				const withExact = anySpan([kind, noRetry, route, user])
				expect.soft(sets(withExact)).toBe(5)
				expect.soft(occurrences(withExact, "has(mapValues(SpanAttributes), 'u1')")).toBe(3)
				expect
					.soft(occurrences(withExact, "positionCaseInsensitive(SpanAttributes['http.route']"))
					.toBe(1)

				// With no exact condition, the first positive attribute condition does.
				const withSubstring = anySpan([kind, route])
				expect.soft(sets(withSubstring)).toBe(3)
				expect
					.soft(occurrences(withSubstring, "positionCaseInsensitive(SpanAttributes['http.route']"))
					.toBe(2)
			}
			{
				// refuses a malformed any-span filter list
				const lowered = lowerPipeQuery("list_traces", {
					...baseParams(),
					any_span_attribute_filters: [{ key: "user.id", mode: "nope" }],
				})
				expect(lowered).toBeDefined()
				const error = Effect.runSync(Effect.flip(lowered ?? Effect.void))
				expect(String(error)).toContain("any_span_attribute_filters")
			}
		})
	})

	describe("top_operations", () => {
		const params = { ...baseParams(), service_name: "api", metric: "p95_duration" }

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

			it("applies no status filter when has_error is absent", () => {
				const sql = sqlFor()
				expect.soft(sql).toContain("OrgId = 'test-org'")
				expect.soft(sql).not.toContain("StatusCode != 'Error'")

				// treats an empty has_error value as absent
				expect.soft(sqlFor("")).toBe(sqlFor())

				// keeps only non-errored spans when has_error is false
				for (const raw of [false, "0", "false"]) {
					expect.soft(sqlFor(raw)).toContain("StatusCode != 'Error'")
				}
			})
		})
	}

	it("metric_attribute_values reads metric-scoped values for the given key", () => {
		{
			const result = compilePipeQuery("metric_attribute_values", {
				...baseParams(),
				attribute_key: "group",
				limit: 50,
			})
			expect(result).toBeDefined()
			expect(result!.sql).toContain("attribute_values_hourly")
			expect(result!.sql).toContain("'metric'")
			expect(result!.sql).toContain("group")
		}
		{
			// metric_attribute_keys ignores an invalid metric_type and stays on the rollup
			const result = compilePipeQuery("metric_attribute_keys", {
				...baseParams(),
				metric_name: "http.server.duration",
				metric_type: "not-a-type",
			})
			expect(result).toBeDefined()
			expect(result!.sql).toContain("attribute_keys_hourly")
		}
	})

	describe("logs free-text search param", () => {
		// The dispatch reads `str("search")` for both list_logs and logs_count;
		// callers must emit `search` (not `body_search`) or the filter is dropped.
		it("ignores stale body_search keys on log reads", () => {
			for (const pipe of ["list_logs", "logs_count"] as const) {
				const result = compilePipeQuery(pipe, { ...baseParams(), body_search: "boom" })
				expect.soft(result, `${pipe} ignores the stale body_search key`).toBeDefined()
				expect
					.soft(result!.sql, `${pipe} ignores the stale body_search key`)
					.not.toContain("Body ILIKE")
			}
		})
	})

	// The page and its count must read the same rows: a filter one pipe drops makes the total a lie.
	describe("logs pipes share one filter set", () => {
		const LOG_PIPES = ["list_logs", "list_log_pattern_samples", "logs_count"] as const

		for (const pipe of LOG_PIPES) {
			it.effect(`${pipe} rejects a malformed attribute filter list`, () =>
				Effect.gen(function* () {
					const failure = yield* Effect.flip(
						lowerPipeQuery(pipe, { ...baseParams(), attribute_filters: [{ value: "x" }] })!,
					)
					expect(failure.code).toBe("InvalidLiteral")
				}),
			)
		}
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
})

describe("buildAttributeFiltersFromParams", () => {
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

			// rejects unparseable start_time or end_time across both-defined and end-only windows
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
		expect.soft(Arr.fromIterable(Str.matchAll(/ServiceName = 'checkout'/g)(overview))).toHaveLength(2)

		const compare = compilePipeQuery("service_overview_compare", {
			...baseParams(),
			service_name: "checkout",
			current_start_time: "2024-01-02 00:00:00",
			current_end_time: "2024-01-03 00:00:00",
			previous_start_time: "2024-01-01 00:00:00",
			previous_end_time: "2024-01-02 00:00:00",
		})!.sql
		// Two periods × two tiers = 4 occurrences of ServiceName = 'checkout'.
		expect.soft(Arr.fromIterable(Str.matchAll(/ServiceName = 'checkout'/g)(compare))).toHaveLength(4)

		// gates custom_traces_timeseries minutely rollup on service_overview_minutely capability
		const withMinutely = compilePipeQuery("custom_traces_timeseries", {
			...baseParams(),
			root_only: "1",
			bucket_seconds: 3600,
		})!.sql
		expect.soft(withMinutely).toContain("service_overview_minutely")
		expect.soft(withMinutely).toContain("service_overview_hourly")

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
		expect.soft(hourlyFallback).not.toContain("service_overview_minutely")
		expect.soft(hourlyFallback).toContain("service_overview_hourly")

		const subHourFallback = Effect.runSync(
			lowerPipeQuery(
				"custom_traces_timeseries",
				{ ...baseParams(), root_only: "1", bucket_seconds: 300 },
				withoutMinutelyCaps,
			)!,
		).sql
		expect.soft(subHourFallback).not.toContain("service_overview_minutely")
		expect.soft(subHourFallback).not.toContain("service_overview_hourly")
		expect.soft(subHourFallback).toContain("FROM service_overview_spans")
	})
})
