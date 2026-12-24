import { describe, expect, it } from "@effect/vitest"
import type {
	MigrationEventRecord,
	MigrationLogRecord,
	MigrationMetricRecord,
	MigrationSpanRecord,
} from "@maple/domain/migration/spec"
import { NOT_LIVE_YET } from "@maple/domain/migration/model"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { cutOf } from "./cut"
import { eventRefusalOf, eventsToRequest, isPageView, pageViewsToRequest } from "./events-to-rows"
import { logsToOtlp } from "./logs-to-otlp"
import { metricsToOtlp } from "./metrics-to-otlp"
import { MIGRATION } from "./migration-test-support"
import { millisOf, nanosOf } from "./otlp"
import { spansToOtlp } from "./spans-to-otlp"

const SECOND = Date.UTC(2026, 11, 1, 10) / 1000
const TRACE = "0123456789abcdef0123456789abcdef"
const SPAN = "0123456789abcdef"
const text = (key: string, stringValue: string) => ({ key, value: { stringValue } })
const ORIGIN = { migrationId: MIGRATION, tool: "sentry" }
const ours = [text("maple.migration.id", MIGRATION), text("maple.migration.tool", "sentry")]

describe("times", () => {
	it("keep every digit and follow the zone", () => {
		expect(nanosOf("2026-12-01T10:00:00Z")).toBe(BigInt(SECOND) * 1_000_000_000n)
		expect(nanosOf("2026-12-01T10:00:00.5Z")).toBe(BigInt(SECOND) * 1_000_000_000n + 500_000_000n)
		expect(nanosOf("2026-12-01T10:00:00.123456789Z")).toBe(BigInt(SECOND) * 1_000_000_000n + 123_456_789n)
		expect(nanosOf("2026-12-01T12:00:00.1+02:00")).toBe(BigInt(SECOND) * 1_000_000_000n + 100_000_000n)
		expect(millisOf("2026-12-01T10:00:00.123999999Z")).toBe(SECOND * 1000 + 123)
	})
})

describe("logsToOtlp", () => {
	const log: MigrationLogRecord = {
		type: "log",
		time: "2026-12-01T10:00:00.000000001Z",
		service: "api",
		body: "hello",
	}

	it("maps every field", () => {
		const request = logsToOtlp(
			[
				{
					...log,
					environment: "production",
					severity: "warn",
					trace_id: TRACE,
					span_id: SPAN,
					attributes: { text: "a", whole: 3, part: 1.5, flag: true, list: ["x", "y"] },
					resource: { "host.name": "h1", "service.name": "from the old tool" },
					source_id: "abc",
				},
			],
			ORIGIN,
		)
		expect(request).toMatchObject({ path: "/v1/logs", contentType: "application/json", records: 1 })
		expect(JSON.parse(request.body)).toEqual({
			resourceLogs: [
				{
					resource: {
						attributes: [
							text("host.name", "h1"),
							text("service.name", "api"),
							text("deployment.environment.name", "production"),
							...ours,
						],
					},
					scopeLogs: [
						{
							scope: { name: "maple.migration" },
							logRecords: [
								{
									timeUnixNano: `${SECOND}000000001`,
									observedTimeUnixNano: `${SECOND}000000001`,
									severityNumber: 13,
									severityText: "WARN",
									body: { stringValue: "hello" },
									attributes: [
										text("text", "a"),
										{ key: "whole", value: { intValue: "3" } },
										{ key: "part", value: { doubleValue: 1.5 } },
										{ key: "flag", value: { boolValue: true } },
										{
											key: "list",
											value: {
												arrayValue: {
													values: [{ stringValue: "x" }, { stringValue: "y" }],
												},
											},
										},
										text("maple.migration.source_id", "abc"),
									],
									traceId: TRACE,
									spanId: SPAN,
								},
							],
						},
					],
				},
			],
		})
	})

	it("names each resource once", () => {
		const body = JSON.parse(
			logsToOtlp([log, { ...log, service: "web" }, { ...log, body: "again" }], ORIGIN).body,
		)
		expect(
			body.resourceLogs.map(
				(group: { scopeLogs: [{ logRecords: Array<unknown> }] }) =>
					group.scopeLogs[0].logRecords.length,
			),
		).toEqual([2, 1])
	})
})

describe("spansToOtlp", () => {
	const span: MigrationSpanRecord = {
		type: "span",
		trace_id: TRACE,
		span_id: SPAN,
		name: "GET /",
		service: "api",
		time: "2026-12-01T10:00:00.25Z",
		duration_ms: 1.5,
	}
	const mapped = (record: MigrationSpanRecord) =>
		JSON.parse(spansToOtlp([record], ORIGIN).body).resourceSpans[0].scopeSpans[0].spans[0]

	it("maps ids, kind, times and a plain span without a status", () => {
		expect(mapped(span)).toEqual({
			traceId: TRACE,
			spanId: SPAN,
			name: "GET /",
			kind: 1,
			startTimeUnixNano: `${SECOND}250000000`,
			endTimeUnixNano: `${SECOND}251500000`,
			attributes: [],
			events: [],
			status: { code: 0 },
		})
		expect(mapped({ ...span, parent_span_id: SPAN, kind: "consumer", status: "ok" })).toMatchObject({
			parentSpanId: SPAN,
			kind: 5,
			status: { code: 1 },
		})
	})

	it("records the exception as an event at the span's end and marks the span failed", () => {
		expect(
			mapped({ ...span, exception: { type: "TypeError", message: "x", stack: "at y" } }),
		).toMatchObject({
			status: { code: 2, message: "x" },
			events: [
				{
					name: "exception",
					timeUnixNano: `${SECOND}251500000`,
					attributes: [
						text("exception.type", "TypeError"),
						text("exception.message", "x"),
						text("exception.stacktrace", "at y"),
					],
				},
			],
		})
		// A caught error on a span the old tool calls fine stays fine.
		expect(mapped({ ...span, status: "ok", exception: { type: "E", message: "x" } }).status).toEqual({
			code: 1,
		})
	})
})

describe("metricsToOtlp", () => {
	it("keeps gauges and turns counters into delta sums", () => {
		const point: MigrationMetricRecord = {
			type: "metric",
			time: "2026-12-01T10:00:00Z",
			service: "api",
			name: "requests",
			kind: "counter",
			value: 5,
			unit: "1",
			attributes: { route: "/" },
		}
		const request = metricsToOtlp(
			[
				point,
				{ ...point, value: 7 },
				{ ...point, name: "memory", kind: "gauge", unit: "By", value: 1.5 },
			],
			ORIGIN,
		)
		expect(request.records).toBe(3)
		const time = `${SECOND}000000000`
		const pointOf = (asDouble: number) => ({
			startTimeUnixNano: time,
			timeUnixNano: time,
			asDouble,
			attributes: [text("route", "/")],
		})
		expect(JSON.parse(request.body).resourceMetrics[0].scopeMetrics[0].metrics).toEqual([
			{
				name: "requests",
				unit: "1",
				sum: {
					aggregationTemporality: 1,
					isMonotonic: true,
					dataPoints: [pointOf(5), pointOf(7)],
				},
			},
			{ name: "memory", unit: "By", gauge: { dataPoints: [pointOf(1.5)] } },
		])
	})
})

describe("eventsToRequest", () => {
	const event: MigrationEventRecord = {
		type: "event",
		time: "2026-12-01T10:00:00.5+00:00",
		name: "signup",
		user_id: "u1",
		anonymous_id: "a1",
		session_id: "s1",
		service: "web",
		environment: "production",
		source_id: "e1",
		properties: { plan: "pro", seats: 3, tags: ["a"] },
	}
	const rows = (body: string) => Arr.map(Str.split("\n")(body), (line) => JSON.parse(line))
	const attributes = {
		"maple.migration.id": MIGRATION,
		"maple.migration.tool": "sentry",
		"deployment.environment.name": "production",
		"maple.migration.source_id": "e1",
		plan: "pro",
		seats: "3",
		tags: '["a"]',
	}

	it("sends page views as Maple's own page views and the rest as product events", () => {
		const pageView = { ...event, name: "$pageview", url: "https://a.test/x" }
		expect([isPageView(pageView), isPageView(event)]).toEqual([true, false])
		const pageViews = pageViewsToRequest([pageView], ORIGIN)
		const events = eventsToRequest([event, { ...event, name: "$screen" }], ORIGIN)
		expect([pageViews.path, pageViews.records]).toEqual(["/v1/sessionEvents", 1])
		expect([events.path, events.records]).toEqual(["/v1/events", 2])
		expect(rows(pageViews.body)).toEqual([
			{
				session_id: "s1",
				visitor_id: "a1",
				user_id: "u1",
				timestamp: "2026-12-01 10:00:00.500000000",
				seq: 0,
				type: "navigation",
				url: "https://a.test/x",
				attributes,
			},
		])
		expect(rows(events.body)).toMatchObject([
			{ name: "signup", source: "server", timestamp: event.time, service_name: "web", attributes },
			{ name: "$screen", source: "mobile" },
		])
	})

	it("keeps the migration id when an event has more attributes than the gateway keeps", () => {
		const properties = Rec.fromEntries(Arr.makeBy(40, (index) => [`a${index}`, index] as const))
		const request = eventsToRequest([{ ...event, properties }], ORIGIN)
		const [row] = rows(request.body)
		expect(Rec.keys(row.attributes)).toHaveLength(32)
		expect(row.attributes["maple.migration.id"]).toBe(MIGRATION)
		expect(row.attributes["maple.migration.tool"]).toBe("sentry")
	})

	it("lets no property take the place of the import's own attributes", () => {
		const properties = {
			"maple.migration.id": "x",
			"maple.migration.tool": "x",
			"maple.migration.source_id": "x",
			"deployment.environment.name": "x",
			plan: "pro",
			seats: 3,
			tags: ["a"],
		}
		const attributesOf = (record: MigrationEventRecord) =>
			rows(eventsToRequest([record], ORIGIN).body)[0].attributes
		expect(attributesOf({ ...event, properties })).toEqual(attributes)
		// Names that are numbers come first in an object.
		const numbers = Rec.fromEntries(Arr.makeBy(40, (index) => [`${index}`, index] as const))
		expect(attributesOf({ ...event, properties: numbers })).toMatchObject({
			"maple.migration.id": MIGRATION,
			"maple.migration.tool": "sentry",
		})
	})

	it("knows what the gateway would drop", () => {
		const now = Date.UTC(2026, 11, 20)
		expect(eventRefusalOf(event, now)).toBe(null)
		expect(eventRefusalOf({ ...event, time: "2026-11-19T00:00:00Z" }, now)).toBe("too_old")
		expect(eventRefusalOf({ ...event, name: "$autocapture" }, now)).toBe("name")
		expect(eventRefusalOf({ ...event, name: "$identify" }, now)).toBe(null)
		expect(eventRefusalOf({ ...event, name: Str.repeat(65)("é") }, now)).toBe("name")
	})
})

describe("cutOf", () => {
	const services = [
		{
			service: "api",
			skipped: false,
			liveSince: { traces: 100, logs: 200, metrics: null },
			knownDays: null,
		},
		{
			service: "web",
			skipped: false,
			liveSince: { traces: null, logs: 50, metrics: null },
			knownDays: null,
		},
		{ service: "old", skipped: false, liveSince: NOT_LIVE_YET, knownDays: null },
		{
			service: "left-out",
			skipped: true,
			liveSince: { traces: 10, logs: 10, metrics: 10 },
			knownDays: null,
		},
	]

	const DAY = "2026-12-01"
	const file = (signal: "logs" | "traces" | "metrics" | "events", wasImportedBefore = false) => ({
		signal,
		day: DAY,
		wasImportedBefore,
		earlier: [],
	})

	it("ends each service and signal at its own first live row", () => {
		const cutLogs = cutOf(services, file("logs"))
		expect([cutLogs("api", 199), cutLogs("api", 200), cutLogs("web", 50)]).toEqual([false, true, true])
		expect(cutOf(services, file("traces"))("api", 100)).toBe(true)
	})

	it("ends a signal that has not arrived with the service's first one", () => {
		expect(cutOf(services, file("metrics"))("api", 100)).toBe(true)
		expect(cutOf(services, file("metrics"))("api", 99)).toBe(false)
	})

	it("ends a service only an earlier migration knows where that saw it live", () => {
		const earlier = [
			{
				migrationId: "m0",
				service: "db",
				liveSince: { traces: null, logs: 40, metrics: null },
				knownDays: null,
				movedEvents: false,
			},
			// This migration knows it, and it is not live.
			{
				migrationId: "m0",
				service: "old",
				liveSince: { traces: 10, logs: null, metrics: null },
				knownDays: null,
				movedEvents: false,
			},
		]
		const cutLogs = cutOf(services, { ...file("logs"), earlier })
		expect([cutLogs("db", 39), cutLogs("db", 40)]).toEqual([false, true])
		expect([cutLogs("stranger", 49), cutLogs("stranger", 50)]).toEqual([false, true])
		expect(cutLogs("old", 1_000)).toBe(false)
		// Its traces did not arrive then, so the first live service ends them.
		const cutTraces = cutOf(services, { ...file("traces"), earlier })
		expect([cutTraces("db", 49), cutTraces("db", 50)]).toEqual([false, true])
	})

	it("cuts nothing of a service that is not live", () => {
		expect(cutOf(services, file("logs"))("old", 1_000)).toBe(false)
	})

	it("ends a service that was left out where it went live all the same", () => {
		const cutLogs = cutOf(services, file("logs"))
		expect([cutLogs("left-out", 9), cutLogs("left-out", 10)]).toEqual([false, true])
	})

	it("ends events without a service at the first live service", () => {
		const cut = cutOf(services, file("events"))
		expect([cut(undefined, 49), cut(undefined, 50), cut("api", 99)]).toEqual([false, true, false])
	})

	it("ends a name that is no service of the migration at the first live service", () => {
		const cut = cutOf(services, file("metrics"))
		expect([cut("aws", 49), cut("aws", 50)]).toEqual([false, true])
	})

	it("leaves out a day Maple has of the service, per signal", () => {
		const known = [
			{
				service: "api",
				skipped: false,
				liveSince: NOT_LIVE_YET,
				knownDays: { traces: [], logs: [DAY], metrics: [] },
			},
		]
		expect(cutOf(known, file("logs"))("api", 1)).toBe(true)
		expect(cutOf(known, { ...file("logs"), day: "2026-12-02" })("api", 1)).toBe(false)
		expect(cutOf(known, file("traces"))("api", 1)).toBe(false)
		expect(cutOf(known, file("logs"))("aws", 1)).toBe(false)
		// Also of a service only an earlier migration knows.
		const db = {
			migrationId: "m0",
			service: "db",
			liveSince: { traces: null, logs: Date.UTC(2026, 11, 4), metrics: null },
			knownDays: { traces: [], logs: [DAY], metrics: [] },
			movedEvents: false,
		}
		expect(cutOf(known, { ...file("logs"), earlier: [db] })("db", 1)).toBe(true)
		expect(cutOf(known, { ...file("traces"), earlier: [db] })("db", 1)).toBe(false)
	})

	it("ends a service on the day it went live in an earlier migration", () => {
		const at = Date.parse(`${DAY}T13:00:00Z`)
		const later = at + 86_400_000
		const again = [
			{
				service: "api",
				skipped: false,
				liveSince: { traces: later, logs: later, metrics: null },
				knownDays: null,
			},
		]
		const before = {
			migrationId: "earlier",
			service: "api",
			liveSince: { ...NOT_LIVE_YET, logs: at },
			knownDays: null,
		}
		const earlier = [{ ...before, movedEvents: true }]
		const cutLogs = cutOf(again, { ...file("logs"), earlier })
		expect([cutLogs("api", at - 1), cutLogs("api", at)]).toEqual([false, true])
		// Which of the days after it Maple has is known day by day, but not of events.
		const nextDay = { day: "2026-12-02", earlier }
		expect(cutOf(again, { ...file("logs"), ...nextDay })("api", at + 1)).toBe(false)
		expect(cutOf(again, { ...file("events"), ...nextDay })("api", at + 1)).toBe(true)
		// Its events come to Maple only since a migration of a tool that has some.
		const noEvents = [{ ...before, movedEvents: false }]
		expect(cutOf(again, { ...file("events"), ...nextDay, earlier: noEvents })("api", at + 1)).toBe(false)
		// Nothing of a signal that did not arrive then is there twice.
		expect(cutOf(again, { ...file("traces"), earlier })("api", at)).toBe(false)
	})

	it("leaves out a day an earlier migration imported, of every service and signal", () => {
		expect(cutOf(services, file("events", true))("api", 1)).toBe(true)
		expect(cutOf(services, file("logs", true))("aws", 1)).toBe(true)
		expect(cutOf(services, file("logs", true))("api", 1)).toBe(true)
	})
})
