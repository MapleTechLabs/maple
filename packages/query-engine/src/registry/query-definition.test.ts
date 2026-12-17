import { describe, expect, it } from "vitest"
import { canonicalJSON } from "@maple/query-client"
import {
	isTimeBucketQueryCachePolicy,
	queryDefinitionCacheIdentity,
	resolveQueryDefinitionCache,
} from "./query-definition"
import { logsTimeseries, type LogsTimeseriesInput } from "./logs"
import { listLogs } from "./queries"
import { buildDirectRouteCacheKey } from "../runtime/query-engine"
import { Effect, Schema } from "effect"
import { ListLogsRequest } from "@maple/domain/http"
import { OrgId } from "@maple/domain"
import { baselineWarehouseCapabilities, type WarehouseCapabilities } from "../capabilities"

const input = (overrides: Partial<LogsTimeseriesInput> = {}): LogsTimeseriesInput => ({
	startTime: "2026-01-01 00:00:00",
	endTime: "2026-01-01 01:00:00",
	bucketSeconds: 300,
	groupBy: ["service"],
	filters: { severity: "ERROR" },
	...overrides,
})

describe("queryDefinitionCacheIdentity", () => {
	it("lets overlapping timeseries windows share the same semantic bucket identity", () => {
		const policy = resolveQueryDefinitionCache(logsTimeseries, input(), 0)
		expect(isTimeBucketQueryCachePolicy(policy)).toBe(true)
		if (!isTimeBucketQueryCachePolicy(policy)) throw new Error("expected time-bucket policy")

		const first = input()
		const overlapping = input({
			startTime: "2026-01-01 00:30:00",
			endTime: "2026-01-01 01:30:00",
		})
		const firstIdentity = queryDefinitionCacheIdentity(logsTimeseries, first, policy.identity(first))
		const overlappingIdentity = queryDefinitionCacheIdentity(
			logsTimeseries,
			overlapping,
			policy.identity(overlapping),
		)

		expect(canonicalJSON(firstIdentity)).toBe(canonicalJSON(overlappingIdentity))
	})

	it("keeps genuinely different query plans apart", () => {
		const policy = resolveQueryDefinitionCache(logsTimeseries, input(), 0)
		if (!isTimeBucketQueryCachePolicy(policy)) throw new Error("expected time-bucket policy")

		const byService = input({ groupBy: ["service"] })
		const bySeverity = input({ groupBy: ["severity"] })
		expect(
			canonicalJSON(
				queryDefinitionCacheIdentity(logsTimeseries, byService, policy.identity(byService)),
			),
		).not.toBe(
			canonicalJSON(
				queryDefinitionCacheIdentity(logsTimeseries, bySeverity, policy.identity(bySeverity)),
			),
		)
	})

	it.each([
		["05", "07"],
		["05.100", "07.900"],
	])("preserves exact listLogs bounds at seconds %s and %s", (a, b) => {
		const nowMs = Date.parse("2026-01-01T12:00:10Z")
		const first = Schema.decodeSync(ListLogsRequest)({
			startTime: "2026-01-01 11:55:00",
			endTime: `2026-01-01 12:00:${a}`,
			service: "api",
		})
		const second = Schema.decodeSync(ListLogsRequest)({
			startTime: "2026-01-01 11:55:00",
			endTime: `2026-01-01 12:00:${b}`,
			service: "api",
		})
		const firstPolicy = resolveQueryDefinitionCache(listLogs, first, nowMs)
		const secondPolicy = resolveQueryDefinitionCache(listLogs, second, nowMs)
		if (firstPolicy === undefined || isTimeBucketQueryCachePolicy(firstPolicy)) {
			throw new Error("expected direct cache policy")
		}
		if (secondPolicy === undefined || isTimeBucketQueryCachePolicy(secondPolicy)) {
			throw new Error("expected direct cache policy")
		}
		expect(firstPolicy.snapWindowSeconds).toBe(0)
		expect(secondPolicy.snapWindowSeconds).toBe(0)
		const firstKey = buildDirectRouteCacheKey("org_1", "all", listLogs.id, first, firstPolicy)
		const secondKey = buildDirectRouteCacheKey("org_1", "all", listLogs.id, second, secondPolicy)
		expect(firstKey).not.toBe(secondKey)
	})
})

describe("listLogs event names", () => {
	const orgId = OrgId.make("org_list_logs")
	const window = { startTime: "2026-01-01 11:55:00", endTime: "2026-01-01 12:00:00" }
	const plain = Schema.decodeSync(ListLogsRequest)(window)
	const named = (eventNames: ReadonlyArray<string>) =>
		Schema.decodeSync(ListLogsRequest)({ ...window, eventNames })
	const sqlOf = (request: ListLogsRequest, capabilities: WarehouseCapabilities) =>
		Effect.runSync(listLogs.compile(request, orgId, capabilities)).sql
	const withColumn: WarehouseCapabilities = {
		...baselineWarehouseCapabilities(),
		columns: new Set(["logs.EventName"]),
	}

	it("filters the page on the attribute where the warehouse has no event name column", () => {
		const sql = sqlOf(named(["cart.add", "checkout.failed"]), baselineWarehouseCapabilities())
		expect(sql).toContain("LogAttributes['event.name'] IN ('cart.add', 'checkout.failed')")
		expect(sql).not.toContain("EventName")
	})

	it("filters the page on the column where the probe saw it", () => {
		const sql = sqlOf(named(["cart.add"]), withColumn)
		expect(sql).toContain("EventName IN ('cart.add')")
	})

	it("compiles the same statement as before when no event name is picked", () => {
		expect(sqlOf(plain, withColumn)).toBe(sqlOf(plain, baselineWarehouseCapabilities()))
		expect(sqlOf(plain, withColumn)).not.toContain("EventName")
	})
})
