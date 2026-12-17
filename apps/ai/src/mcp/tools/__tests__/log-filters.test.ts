import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { ExploreAttributesOutput, MineLogPatternsOutput, SearchLogsOutput } from "@maple/domain/mcp-outputs"
import { installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import type { McpToolResult } from "../types"

const WINDOW = { start_time: "2026-09-24 05:00:00", end_time: "2026-09-24 06:00:00" }

const logRow = {
	timestamp: "2026-09-24 05:30:00",
	exactTimestamp: "2026-09-24 05:30:00.000000000",
	severityText: "ERROR",
	severityNumber: 17,
	serviceName: "checkout",
	body: "payment failed for order 7",
	traceId: "",
	spanId: "",
	recordIdentity: "0123456789ABCDEF0123456789ABCDEF",
	scopeName: "",
	scopeVersion: "",
	logAttributes: JSON.stringify({ "event.name": "payment.failed", "order.id": "7" }),
	resourceAttributes: JSON.stringify({ "k8s.pod.name": "checkout-7d9" }),
}

/** The log record keys the rollup holds: any other key is read as a resource attribute. */
let recordKeys: ReadonlyArray<string> = ["event.name", "order.id"]
/** What the log page read returns; emptied to exercise the empty result. */
let logRows: ReadonlyArray<unknown> = [logRow]
let logTotal = 1
const logSql: string[] = []
const rollupSql: string[] = []

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse([
		// Values first: a resource value read also counts the key rollup's rows to pick its scope.
		{
			match: (sql) => Str.includes("FROM attribute_values_hourly")(sql) && (rollupSql.push(sql), true),
			rows: () => [{ attributeValue: "payment.failed", usageCount: 4 }],
		},
		{
			match: (sql) => Str.includes("attribute_keys_hourly")(sql) && (rollupSql.push(sql), true),
			rows: () => Arr.map(recordKeys, (attributeKey) => ({ attributeKey, usageCount: 10 })),
		},
		{
			match: (sql) =>
				/\bfrom\s+logs/i.test(sql) && Str.includes(" AS total")(sql) && (logSql.push(sql), true),
			rows: () => [{ total: logTotal }],
		},
		{ match: (sql) => /\bfrom\s+logs\b/i.test(sql) && (logSql.push(sql), true), rows: () => logRows },
	])
	rt = makeEvalRuntime()
})

beforeEach(() => {
	recordKeys = ["event.name", "order.id"]
	logRows = [logRow]
	logTotal = 1
	logSql.length = 0
	rollupSql.length = 0
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (tool: string, params: Record<string, unknown>) =>
	runToolDirect(rt, tool, { ...WINDOW, ...params }) as Promise<McpToolResult>
const everyLogRead = (text: string) => Arr.every(logSql, (sql) => Str.includes(text)(sql))

describe("search_logs filters", () => {
	const decode = (result: McpToolResult) =>
		Schema.decodeUnknownSync(SearchLogsOutput)(result.structuredContent)

	it("matches a log attribute on the record and an unknown key on the resource, in page and count", async () => {
		const result = await call("search_logs", {
			attribute_filters: [
				{ key: "order.id", value: "7" },
				{ key: "k8s.pod.name", value: "checkout-7d9" },
			],
		})
		// The page and its count: a filter only one of them applied would make the total a lie.
		expect(logSql).toHaveLength(2)
		expect(everyLogRead("LogAttributes['order.id'] = '7'")).toBe(true)
		expect(everyLogRead("ResourceAttributes['k8s.pod.name'] = 'checkout-7d9'")).toBe(true)
		// The scope came from the log scope of the key rollup, not from trace keys.
		expect(Arr.some(rollupSql, (sql) => Str.includes("AttributeScope = 'log'")(sql))).toBe(true)

		const output = decode(result)
		expect(output.filters?.attributeFilters).toEqual([
			{ key: "order.id", mode: "equals", value: "7", scope: "span" },
			{ key: "k8s.pod.name", mode: "equals", value: "checkout-7d9", scope: "resource" },
		])
		expect(output.decisions?.[0]).toContain('"k8s.pod.name" matched on resource attributes')
		expect(markdown(result)).toContain("order.id = 7 AND resource k8s.pod.name = checkout-7d9")
	})

	it("asks the logs' own resource keys, not the traces', once the record catalogue is cut at its cap", async () => {
		recordKeys = Arr.makeBy(500, (index) => `key.${index}`)
		// A window of its own: the key catalogue is cached per window.
		await call("search_logs", {
			start_time: "2026-09-23 05:00:00",
			end_time: "2026-09-23 06:00:00",
			attribute_filters: [{ key: "k8s.pod.name", value: "checkout-7d9" }],
		})
		// Two key reads: the record scope, then the log resource scope.
		expect(rollupSql).toHaveLength(2)
		expect(rollupSql[0]).toContain("AttributeScope = 'log'")
		expect(rollupSql[1]).toContain("'log_resource'")
		// Past the record cap the resource read reaches 1000 keys, as the trace one it replaced did.
		expect(rollupSql[1]).toMatch(/LIMIT 1000\b/)
	})

	it("takes a stated scope without reading the key catalogue", async () => {
		const result = await call("search_logs", {
			attribute_filters: JSON.stringify([
				{ key: "host.name", value: "ip-10-0-0-1", scope: "resource" },
			]),
		})
		expect(result.isError).not.toBe(true)
		expect(rollupSql).toHaveLength(0)
		expect(logSql).toHaveLength(2)
		expect(everyLogRead("ResourceAttributes['host.name'] = 'ip-10-0-0-1'")).toBe(true)
	})

	it("filters by environment, by a severity floor and by event name", async () => {
		const result = await call("search_logs", {
			environment: "production",
			min_severity: "WARN",
			event_name: "payment.failed",
		})
		expect(logSql).toHaveLength(2)
		expect(everyLogRead("'production'")).toBe(true)
		expect(everyLogRead("SeverityNumber >= 13")).toBe(true)
		expect(everyLogRead("LogAttributes['event.name'] = 'payment.failed'")).toBe(true)
		expect(decode(result).filters).toEqual({
			environment: "production",
			minSeverity: "WARN",
			eventName: "payment.failed",
		})
		expect(markdown(result)).toContain("WARN and above")
		expect(markdown(result)).toContain("Event: payment.failed")
	})

	it("returns only cause-bearing attributes by default, and the whole record when asked", async () => {
		const [entry] = decode(await call("search_logs", {})).logs
		expect(entry?.attributes).toBeUndefined()
		expect(entry?.resourceAttributes).toBeUndefined()

		const result = await call("search_logs", { include_attributes: true, limit: 200 })
		const output = decode(result)
		expect(output.logs[0]?.attributes).toEqual({ "event.name": "payment.failed", "order.id": "7" })
		expect(output.logs[0]?.resourceAttributes).toEqual({ "k8s.pod.name": "checkout-7d9" })
		// Whole records are large: the page is capped, and says so.
		expect(output.pagination?.limit).toBe(10)
		expect(output.decisions).toEqual(["limit: capped at 10 entries a page with include_attributes"])
		const text = markdown(result)
		expect(text).toContain('"order.id": "7"')
		expect(text).toContain('resource:\n      "k8s.pod.name": "checkout-7d9"')
	})

	it("refuses a malformed attribute filter, naming the parameter", async () => {
		const result = await call("search_logs", { attribute_filters: [{ key: "order.id", mode: "gt" }] })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("attribute_filters")
	})

	it("refuses severity together with min_severity instead of returning their overlap", async () => {
		const result = await call("search_logs", { severity: "INFO", min_severity: "ERROR" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("not both")
		expect(logSql).toHaveLength(0)
	})

	it("returns an event's name on its entry and none on an ordinary log", async () => {
		logRows = [logRow, { ...logRow, body: "GET /cart 200", logAttributes: "{}" }]
		logTotal = 2
		const result = await call("search_logs", {})
		const output = decode(result)
		expect(output.logs[0]?.eventName).toBe("payment.failed")
		expect(output.logs[1]).not.toHaveProperty("eventName")
		const text = markdown(result)
		expect(text).toContain('checkout: event="payment.failed" "payment failed for order 7"')
		expect(text).toContain('checkout: "GET /cart 200"')
	})

	// A full list of filters plus event_name must page: the name goes back as itself, not as a ninth filter.
	it("suggests a next page that keeps every filter it ran under", async () => {
		logTotal = 2
		const keys = ["a", "b", "c", "d", "e", "f", "g"]
		const result = await call("search_logs", {
			attribute_filters: [
				...Arr.map(keys, (key) => ({ key, mode: "exists", scope: "span" })),
				{ key: "k8s.pod.name", value: "checkout-7d9" },
			],
			event_name: "payment.failed",
			include_attributes: true,
			limit: 1,
		})
		const output = decode(result)
		expect(output.pagination?.nextOffset).toBe(1)
		expect(output.filters?.attributeFilters).toHaveLength(8)
		const next = Arr.findFirst(Str.split("\n")(markdown(result)), (line) =>
			Str.includes("offset=1")(line),
		)
		const line = Option.getOrThrow(next)
		expect(line).toContain('event_name="payment.failed"')
		expect(line).toContain("include_attributes=true")
		expect(line).toContain("k8s.pod.name")
		expect(line).toContain("resource")
	})

	it("hints at the resource scope when a key picked on the log record matches nothing", async () => {
		logRows = []
		logTotal = 0
		const text = markdown(
			await call("search_logs", { attribute_filters: [{ key: "order.id", value: "9" }] }),
		)
		expect(text).toContain('"order.id" matched on log record attributes; add "scope":"resource"')
		expect(text).toContain("explore_attributes source=logs")
	})
})

describe("log pattern tools take environment and min_severity", () => {
	it("mine_log_patterns filters its sample by both", async () => {
		const result = await call("mine_log_patterns", { environment: "production", min_severity: "ERROR" })
		expect(logSql).toHaveLength(1)
		expect(everyLogRead("'production'")).toBe(true)
		expect(everyLogRead("SeverityNumber >= 17")).toBe(true)
		const output = Schema.decodeUnknownSync(MineLogPatternsOutput)(result.structuredContent)
		expect(output.filters).toEqual({ environment: "production", minSeverity: "ERROR" })
	})

	it("compare_log_patterns filters both samples and both counts by the severity floor", async () => {
		await runToolDirect(rt, "compare_log_patterns", {
			around_time: "2026-09-24 06:00:00",
			min_severity: "WARN",
		})
		// A count that ignored the floor would scale each template against every log in the period.
		expect(logSql).toHaveLength(4)
		expect(everyLogRead("SeverityNumber >= 13")).toBe(true)
	})
})

describe("explore_attributes source=logs", () => {
	const decode = (result: McpToolResult) =>
		Schema.decodeUnknownSync(ExploreAttributesOutput)(result.structuredContent)

	it("lists log record keys from the log scope, and points at scope=resource for the resource's keys", async () => {
		const result = await call("explore_attributes", { source: "logs" })
		expect(rollupSql).toHaveLength(1)
		expect(rollupSql[0]).toContain("AttributeScope = 'log'")
		expect(Arr.map(decode(result).keys ?? [], (k) => k.key)).toEqual(["event.name", "order.id"])
		const text = markdown(result)
		expect(text).toContain("logs (log record attributes)")
		expect(text).toContain("are listed by scope=resource")
		expect(text).not.toContain("have no key catalogue")
		expect(text).toContain('explore_attributes source="logs" key="event.name"')
	})

	it("lists a log record key's values from the log scope", async () => {
		const result = await call("explore_attributes", { source: "logs", key: "event.name" })
		expect(rollupSql).toHaveLength(1)
		expect(rollupSql[0]).toContain("AttributeScope = 'log'")
		expect(decode(result).values).toEqual([{ value: "payment.failed", count: 4 }])
		expect(markdown(result)).toContain("search_logs attribute_filters=")
	})

	it("says when `service` could not be applied, and keeps the window on the values call", async () => {
		const text = markdown(await call("explore_attributes", { source: "logs", service: "checkout" }))
		expect(text).toContain("`service` was not applied")
		expect(text).toContain(`key="event.name" start_time="${WINDOW.start_time}"`)
	})

	it("answers scope=resource with the log resource keys the rollup holds", async () => {
		recordKeys = ["service.version", "k8s.namespace.name"]
		const result = await call("explore_attributes", { source: "logs", scope: "resource" })
		// One read of the key rollup, on the log resource scope (trace-fed scope only as its fallback).
		expect(rollupSql).toHaveLength(1)
		expect(rollupSql[0]).toContain("attribute_keys_hourly")
		expect(rollupSql[0]).toContain("'log_resource'")
		expect(rollupSql[0]).not.toContain("AttributeScope = 'log'")
		const output = decode(result)
		expect(output.scope).toBe("resource")
		expect(Arr.map(output.keys ?? [], (k) => k.key)).toEqual(["service.version", "k8s.namespace.name"])
		const text = markdown(result)
		expect(text).toContain("Listed from the resources of log records")
		expect(text).not.toContain("not catalogued")
		expect(text).toContain('explore_attributes source="logs" key="service.version" scope="resource"')
	})

	it("lists a log resource key's values from the log resource scope", async () => {
		const result = await call("explore_attributes", {
			source: "logs",
			scope: "resource",
			key: "service.version",
		})
		expect(rollupSql).toHaveLength(1)
		expect(rollupSql[0]).toContain("attribute_values_hourly")
		expect(rollupSql[0]).toContain("'log_resource'")
		const output = decode(result)
		expect(output.scope).toBe("resource")
		expect(output.values).toEqual([{ value: "payment.failed", count: 4 }])
		expect(markdown(result)).toContain(String.raw`\"scope\":\"resource\"`)
	})
})
