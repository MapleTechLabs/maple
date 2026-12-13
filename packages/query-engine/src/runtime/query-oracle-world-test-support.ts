// Generated worlds of telemetry rows across up to three orgs, for the query-engine laws on chDB.
// Every org draws from the same small vocabularies (service names, trace and span ids), so rows
// of different orgs collide on everything but OrgId: only the tenant predicate tells them apart.
import { Array as Arr, DateTime, Effect, Number } from "effect"
import { Gen } from "@maple/oracle"
import { chDateTime, chDateTime64, mapOf, quote, type ChdbEngineApi } from "./chdb-oracle-test-support"

/** Yesterday 00:00 UTC: inside every table's TTL, and every hour of the window is complete. */
export const WINDOW_START_MS = DateTime.toEpochMillis(
	DateTime.subtract(DateTime.startOf(DateTime.nowUnsafe(), "day"), { days: 1 }),
)
/** Six hours. */
export const WINDOW_SECONDS = 21_600

export const SERVICES = ["api", "web", "worker"] as const
export const SPAN_NAMES = ["GET /a", "POST /b", "db.query"] as const
export const ENVIRONMENTS = ["prod", "staging"] as const
export const SEVERITIES = ["INFO", "WARN", "ERROR"] as const
export const EVENT_NAMES = ["signup", "purchase", "page_view"] as const
export const GAUGE = "cpu.usage"
export const COUNTER = "http.requests"

export interface Span {
	readonly org: number
	/** Seconds from the window start. */
	readonly at: number
	readonly trace: string
	readonly span: string
	readonly parent: string
	readonly service: (typeof SERVICES)[number]
	readonly name: (typeof SPAN_NAMES)[number]
	readonly kind: "Server" | "Client" | "Internal"
	readonly status: "Ok" | "Error" | "Unset"
	readonly durationMs: number
	readonly method: "GET" | "POST"
	readonly tier: "free" | "pro"
	readonly env: (typeof ENVIRONMENTS)[number]
}

export interface Log {
	readonly org: number
	readonly at: number
	readonly service: (typeof SERVICES)[number]
	readonly severity: (typeof SEVERITIES)[number]
	readonly body: "started" | "failed to connect" | "user login"
	readonly trace: string
	readonly tier: "free" | "pro"
	readonly env: (typeof ENVIRONMENTS)[number]
}

export interface Point {
	readonly org: number
	readonly at: number
	readonly kind: "gauge" | "sum"
	readonly service: (typeof SERVICES)[number]
	readonly host: "h1" | "h2"
	readonly value: number
}

export interface ProductEvent {
	readonly org: number
	readonly at: number
	readonly name: (typeof EVENT_NAMES)[number]
	readonly kind: "custom" | "navigation"
	readonly source: "browser" | "server"
	readonly host: "a.example" | "b.example"
	readonly path: "/" | "/pricing"
	readonly user: string
	readonly plan: "free" | "pro"
	readonly amount: number
}

export interface World {
	readonly spans: ReadonlyArray<Span>
	readonly logs: ReadonlyArray<Log>
	readonly points: ReadonlyArray<Point>
	readonly events: ReadonlyArray<ProductEvent>
}

const at = Gen.int(0, Number.decrement(WINDOW_SECONDS))

const span = (orgs: number) =>
	Gen.all({
		org: Gen.int(0, Number.decrement(orgs)),
		at,
		trace: Gen.pick(["t1", "t2", "t3", "t4"]),
		span: Gen.pick(["s1", "s2", "s3", "s4", "s5", "s6"]),
		parent: Gen.pick(["", "", "s1", "s2"]),
		service: Gen.pick(SERVICES),
		name: Gen.pick(SPAN_NAMES),
		kind: Gen.pick(["Server", "Client", "Internal"] as const),
		status: Gen.pick(["Ok", "Error", "Unset"] as const),
		durationMs: Gen.int(1, 2_000),
		method: Gen.pick(["GET", "POST"] as const),
		tier: Gen.pick(["free", "pro"] as const),
		env: Gen.pick(ENVIRONMENTS),
	})

const log = (orgs: number) =>
	Gen.all({
		org: Gen.int(0, Number.decrement(orgs)),
		at,
		service: Gen.pick(SERVICES),
		severity: Gen.pick(SEVERITIES),
		body: Gen.pick(["started", "failed to connect", "user login"] as const),
		trace: Gen.pick(["", "t1", "t2"]),
		tier: Gen.pick(["free", "pro"] as const),
		env: Gen.pick(ENVIRONMENTS),
	})

const point = (orgs: number) =>
	Gen.all({
		org: Gen.int(0, Number.decrement(orgs)),
		at,
		kind: Gen.pick(["gauge", "sum"] as const),
		service: Gen.pick(SERVICES),
		host: Gen.pick(["h1", "h2"] as const),
		value: Gen.int(0, 100),
	})

const productEvent = (orgs: number) =>
	Gen.all({
		org: Gen.int(0, Number.decrement(orgs)),
		at,
		name: Gen.pick(EVENT_NAMES),
		kind: Gen.pick(["custom", "navigation"] as const),
		source: Gen.pick(["browser", "server"] as const),
		host: Gen.pick(["a.example", "b.example"] as const),
		path: Gen.pick(["/", "/pricing"] as const),
		user: Gen.pick(["", "u1", "u2", "u3"]),
		plan: Gen.pick(["free", "pro"] as const),
		amount: Gen.int(0, 50),
	})

/** A world of rows over `orgs` orgs (indices 0 to orgs - 1). */
export const world = (orgs: number, maxRows = 24, minRows = 0): Gen.Arbitrary<World> =>
	Gen.all({
		spans: Gen.array(span(orgs), { minLength: minRows, maxLength: maxRows }),
		logs: Gen.array(log(orgs), { minLength: minRows, maxLength: maxRows }),
		points: Gen.array(point(orgs), { minLength: minRows, maxLength: maxRows }),
		events: Gen.array(productEvent(orgs), { minLength: minRows, maxLength: maxRows }),
	})

export type Table = keyof World

/** Only the given tables' rows: a query reading one source needs no other table filled. */
export const onlyTables = (w: World, tables: ReadonlyArray<Table>): World => ({
	spans: tables.includes("spans") ? w.spans : [],
	logs: tables.includes("logs") ? w.logs : [],
	points: tables.includes("points") ? w.points : [],
	events: tables.includes("events") ? w.events : [],
})

/** The rows that satisfy `keep`, table by table. */
export const filterWorld = (w: World, keep: (row: { readonly org: number }) => boolean): World => ({
	spans: Arr.filter(w.spans, keep),
	logs: Arr.filter(w.logs, keep),
	points: Arr.filter(w.points, keep),
	events: Arr.filter(w.events, keep),
})

const severityNumber = { INFO: 9, WARN: 13, ERROR: 17 } as const

const time = (seconds: number, shiftMs: number) =>
	Number.sumAll([WINDOW_START_MS, Number.multiply(seconds, 1_000), shiftMs])

const spanRow = (orgId: string, s: Span, shiftMs: number) => {
	const ms = time(s.at, shiftMs)
	const events =
		s.status === "Error"
			? `[${quote(chDateTime64(ms))}], ['exception'], [map('exception.type', 'TypeError', 'exception.message', 'boom')]`
			: "[], [], []"
	const attributes = mapOf({ "http.method": s.method, "user.tier": s.tier })
	const resource = mapOf({ "deployment.environment": s.env, "service.namespace": "shop" })
	return `(${quote(orgId)}, ${quote(chDateTime64(ms))}, ${quote(s.trace)}, ${quote(s.span)}, ${quote(s.parent)}, ${quote(s.name)}, ${quote(s.kind)}, ${quote(s.service)}, ${Number.multiply(s.durationMs, 1_000_000)}, ${quote(s.status)}, ${attributes}, ${resource}, ${events})`
}

const logRow = (orgId: string, l: Log, shiftMs: number) => {
	const ms = time(l.at, shiftMs)
	return `(${quote(orgId)}, ${quote(chDateTime64(ms))}, ${quote(chDateTime(ms))}, ${quote(l.trace)}, '', ${quote(l.severity)}, ${severityNumber[l.severity]}, ${quote(l.service)}, ${quote(l.body)}, ${mapOf({ "deployment.environment": l.env })}, ${mapOf({ "user.tier": l.tier })})`
}

const pointRow = (orgId: string, p: Point, shiftMs: number) => {
	const ms = time(p.at, shiftMs)
	const name = p.kind === "gauge" ? GAUGE : COUNTER
	const counter = p.kind === "sum" ? ", 1, true" : ""
	return `(${quote(orgId)}, ${quote(p.service)}, ${quote(name)}, ${quote(chDateTime64(Number.subtract(ms, 10_000)))}, ${quote(chDateTime64(ms))}, ${p.value}, ${mapOf({ route: "/a" })}, ${mapOf({ "host.name": p.host })}${counter})`
}

const eventRow = (orgId: string, e: ProductEvent, shiftMs: number) => {
	const ms = time(e.at, shiftMs)
	const session = e.user === "" ? "" : `sess-${e.user}`
	const visitor = e.user === "" ? "anon" : `v-${e.user}`
	return `(${quote(orgId)}, ${quote(chDateTime64(ms))}, ${quote(e.source)}, ${quote(session)}, ${quote(visitor)}, ${quote(e.user)}, ${quote(e.kind)}, ${quote(e.name)}, ${quote(e.host)}, ${quote(e.path)}, ${mapOf({ plan: e.plan, amount: String(e.amount) })})`
}

const insert = <A extends { readonly org: number }>(
	engine: ChdbEngineApi,
	head: string,
	rows: ReadonlyArray<A>,
	row: (orgId: string, value: A) => string,
	orgIdOf: (index: number) => string,
) =>
	Arr.isReadonlyArrayNonEmpty(rows)
		? engine.exec(
				`${head} VALUES ${Arr.join(
					Arr.map(rows, (value) => row(orgIdOf(value.org), value)),
					", ",
				)}`,
			)
		: Effect.void

const metricColumns =
	"OrgId, ServiceName, MetricName, StartTimeUnix, TimeUnix, Value, Attributes, ResourceAttributes"

/** Insert a world, each row under `orgIdOf(row.org)`, every timestamp moved by `shiftMs`. */
export const insertWorld = (
	engine: ChdbEngineApi,
	w: World,
	orgIdOf: (index: number) => string,
	shiftMs = 0,
) =>
	Effect.all(
		[
			insert(
				engine,
				"INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SpanAttributes, ResourceAttributes, EventsTimestamp, EventsName, EventsAttributes)",
				w.spans,
				(orgId, s) => spanRow(orgId, s, shiftMs),
				orgIdOf,
			),
			insert(
				engine,
				"INSERT INTO logs (OrgId, Timestamp, TimestampTime, TraceId, SpanId, SeverityText, SeverityNumber, ServiceName, Body, ResourceAttributes, LogAttributes)",
				w.logs,
				(orgId, l) => logRow(orgId, l, shiftMs),
				orgIdOf,
			),
			insert(
				engine,
				`INSERT INTO metrics_gauge (${metricColumns})`,
				Arr.filter(w.points, (p) => p.kind === "gauge"),
				(orgId, p) => pointRow(orgId, p, shiftMs),
				orgIdOf,
			),
			insert(
				engine,
				`INSERT INTO metrics_sum (${metricColumns}, AggregationTemporality, IsMonotonic)`,
				Arr.filter(w.points, (p) => p.kind === "sum"),
				(orgId, p) => pointRow(orgId, p, shiftMs),
				orgIdOf,
			),
			insert(
				engine,
				"INSERT INTO product_events (OrgId, Timestamp, Source, SessionId, VisitorId, UserId, Kind, EventName, Host, PagePath, Attributes)",
				w.events,
				(orgId, e) => eventRow(orgId, e, shiftMs),
				orgIdOf,
			),
		],
		{ discard: true },
	)
