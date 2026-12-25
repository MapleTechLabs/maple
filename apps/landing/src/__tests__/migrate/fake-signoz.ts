/**
 * SigNoz's API as in its OpenAPI file (github.com/SigNoz/signoz/blob/main/docs/api/openapi.yml), and
 * ClickHouse's HTTP interface (clickhouse.com/docs/interfaces/http) for reading its tables directly.
 * The tables are those of github.com/SigNoz/signoz-otel-collector, cmd/signozschemamigrator.
 * SQL is not parsed: each statement the adapter sends is recognised and answered from memory.
 */
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { Array as Arr, Number as Num, Option, Order, Predicate, Record as Rec, Schema } from "effect"

export const API_KEY = "signoz_test_key_that_must_never_be_printed"
export const CLICKHOUSE_PASSWORD = "p@ss/that_must_never_be_printed"

const DAY_MS = 86_400_000
const NANOS = 1_000_000n

type Labels = Readonly<Record<string, string>>
/** A row as SigNoz stores it. `at` is in nanoseconds. */
interface Stored {
	readonly at: bigint
	readonly columns: Readonly<Record<string, unknown>>
}

const RESOURCE = {
	"service.name": "checkout-api",
	"deployment.environment": "production",
	"host.name": "web-1",
}
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const typed = (columns: Readonly<Record<string, unknown>> = {}) => ({
	strings: toJson({ "http.route": "/orders" }),
	numbers: toJson({ "http.response.status_code": 200, ratio: 0.123456 }),
	bools: toJson({ cached: true }),
	resources: toJson(RESOURCE),
	...columns,
})

export const logRow = (
	at: bigint,
	index: number,
	columns: Readonly<Record<string, unknown>> = {},
): Stored => ({
	at,
	columns: typed({
		time: String(at),
		id: `2fXy${String(index).padStart(23, "0")}`,
		trace_id: "da6caabcd90e45fdb81f6655824a5f88",
		span_id: "83db1ad17e67dfe7",
		severity_text: "INFO",
		severity_number: 9,
		text: `order ${index} accepted`,
		document: "{}",
		event: "",
		scope_name: "orders",
		scope_version: "",
		...columns,
	}),
})

export const spanRow = (
	at: bigint,
	index: number,
	columns: Readonly<Record<string, unknown>> = {},
): Stored => ({
	at,
	columns: typed({
		time: String(at),
		trace: index.toString(16).padStart(32, "a"),
		span_id: index.toString(16).padStart(16, "b"),
		parent_span_id: "",
		name: "POST /orders",
		kind: 2,
		duration: "1234567",
		status_code: 0,
		status_message: "",
		happened: "[]",
		// The exporter writes the parent as the first reference, empty for a root.
		links: toJson([{ refType: "CHILD_OF" }]),
		origin: toJson({ name: "orders-http", version: "1.2.0" }),
		...columns,
	}),
})

export interface Series {
	readonly metric: string
	readonly temporality: "Cumulative" | "Delta" | "Unspecified"
	readonly grows: boolean
	readonly labels?: Labels
	readonly points: ReadonlyArray<{ readonly at: number; readonly value: number }>
}

const dashboard = (id: string, name: string, legacy = false) => ({
	id,
	orgId: "0199",
	locked: false,
	source: "user",
	schemaVersion: legacy ? "" : "v6",
	name: `dashboard-${id}`,
	tags: [],
	spec: { display: { name } },
	legacy,
})
const panels = {
	latency: {
		kind: "Panel",
		spec: {
			display: { name: "Latency" },
			plugin: { kind: "signoz/TimeSeriesPanel", spec: {} },
			queries: [],
		},
	},
}
const rule = (id: string, alert: string) => ({
	id,
	alert,
	alertType: "LOGS_BASED_ALERT",
	ruleType: "threshold_rule",
	state: "inactive",
	disabled: false,
})
const condition = {
	compositeQuery: { queryType: "builder", queries: [] },
	thresholds: { kind: "basic", spec: [] },
}

const success = (data: unknown) => VendorFake.json({ status: "success", data })
/** pkg/errors/http.go */
const failure = (status: number, type: string, code: string, message: string) =>
	VendorFake.json({ status: "error", error: { type, code, message, errors: [], suggestions: [] } }, status)
/** pkg/web/routerweb/provider.go: any address SigNoz does not know. */
const webPage = () =>
	VendorFake.text("<!doctype html><title>SigNoz</title>", 200, {
		"content-type": "text/html; charset=utf-8",
	})

/** pkg/types/querybuildertypes/querybuildertypesv5/resp.go rounds every number that is not text. */
const sanitize = (value: unknown) => (Predicate.isNumber(value) ? Num.round(value, 3) : value)

const Asked = Schema.fromJsonString(
	Schema.Struct({
		schemaVersion: Schema.Literal("v1"),
		start: Schema.Int,
		end: Schema.Int,
		requestType: Schema.Literals(["raw", "scalar"]),
		compositeQuery: Schema.Struct({
			queries: Schema.Tuple([
				Schema.Struct({
					type: Schema.Literal("clickhouse_sql"),
					spec: Schema.Struct({ name: Schema.String, query: Schema.String }),
				}),
			]),
		}),
	}),
)

interface Answer {
	readonly columns: ReadonlyArray<string>
	readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>
}

export const makeFakeSignoz = (options: {
	readonly logs?: ReadonlyArray<Stored>
	readonly spans?: ReadonlyArray<Stored>
	readonly series?: ReadonlyArray<Series>
	/** What the key may do. A custom role can miss some of it. */
	readonly access?: "viewer" | "no-sql" | "no-dashboards" | "expired"
	/** `v1`: before the lists of dashboards and rules moved. */
	readonly version?: "v1" | "v2"
	/** The Community edition answers 501 to the lists it does not have. */
	readonly edition?: "community"
	/** Answers instead of SigNoz, for outages. */
	readonly before?: (request: VendorFake.VendorFakeRequest) => Response | undefined
}) => {
	const access = options.access ?? "viewer"
	const isOld = options.version === "v1"
	const isCommunity = options.edition === "community"
	const statements: Array<string> = []

	const series = Arr.map(options.series ?? [], (one, index) => ({
		...one,
		fingerprint: String(1000 + index),
	}))
	const samples = Arr.flatMap(series, (one) =>
		Arr.map(one.points, (point) => ({
			at: BigInt(point.at) * NANOS,
			metric: one.metric,
			columns: { series: one.fingerprint, time: String(point.at), amount: String(point.value) },
		})),
	)
	const tableOf = (sql: string): ReadonlyArray<Stored & { readonly metric?: string }> => {
		if (sql.includes("distributed_logs_v2")) return options.logs ?? []
		if (sql.includes("distributed_signoz_index_v3")) return options.spans ?? []
		return sql.includes("distributed_samples_v4") ? samples : []
	}

	const bound = (sql: string, operator: ">=" | "<") => {
		// The last one, after those of a subquery.
		const found = [
			...sql.matchAll(
				new RegExp(
					`(?:timestamp|unix_milli) ${operator} (?:fromUnixTimestamp64Nano\\(toInt64\\()?(\\d+)`,
					"g",
				),
			),
		].at(-1)
		return BigInt(found?.[1] ?? 0) * (sql.includes("unix_milli") ? NANOS : 1n)
	}
	const metricsIn = (sql: string) =>
		new Set(
			Arr.map([...sql.matchAll(/unhex\('([0-9a-f]+)'\)/g)], ([, hex]) =>
				Buffer.from(hex ?? "", "hex").toString(),
			),
		)
	const matching = (sql: string) => {
		const [from, to, named] = [bound(sql, ">="), bound(sql, "<"), metricsIn(sql)]
		return Arr.filter(tableOf(sql), ({ at, metric }) => {
			if (at < from || at >= to) return false
			if (metric === undefined) return true
			const isDerived = metric.startsWith("signoz_")
			if (isDerived === sql.includes("NOT startsWith")) return false
			return named.size === 0 || named.has(metric)
		})
	}
	const countBy = (rows: ReadonlyArray<string>) =>
		Rec.toEntries(Rec.map(Arr.groupBy(rows, String), Arr.length))
	const answerOf = (rows: Answer["rows"]): Answer => ({ columns: Rec.keys(rows[0] ?? {}), rows })

	const run = (sql: string): Answer => {
		statements.push(sql)
		if (sql.includes("signoz_metrics.") && sql.includes("ts_bucket_start"))
			throw new Error("ts_bucket_start is a column of logs and traces only")
		if (sql.endsWith("LIMIT 0")) {
			if (sql.includes("logs_v2"))
				return { columns: ["timestamp", "body", "body_v2", "event_name"], rows: [] }
			return {
				columns: sql.includes("samples_v4")
					? ["unix_milli", "value", "flags"]
					: ["timestamp", ...(isOld ? [] : ["scope"])],
				rows: [],
			}
		}
		if (sql.includes("AS resources") && sql.includes("time_series_v4")) {
			return answerOf(
				Arr.map(
					Arr.filter(series, (one) => metricsIn(sql).has(one.metric)),
					(one) => ({
						series: one.fingerprint,
						metric: one.metric,
						mode: one.temporality,
						grows: String(one.grows),
						measure: "ms",
						labels: toJson({ __temporality__: one.temporality, ...one.labels }),
						scope: toJson({
							"__scope.name__": "orders",
							"__scope.version__": "",
							"__scope.schema_url__": "",
						}),
						resources: toJson({ ...RESOURCE, "__resource.schema_url__": "" }),
					}),
				),
			)
		}
		if (sql.includes("sum(points)")) {
			const from = BigInt(/countIf\(unix_milli >= (\d+)\)/.exec(sql)?.[1] ?? 0) * NANOS
			const rows = matching(sql)
			const totals = Arr.filter(series, (one) => one.temporality === "Cumulative" && one.grows)
			const isNew = (one: { readonly fingerprint: string }) => {
				const own = Arr.filter(rows, (row) => row.columns.series === one.fingerprint)
				return own.length > 0 && Arr.every(own, (row) => row.at >= from)
			}
			const points = Arr.length(Arr.filter(rows, (row) => row.at >= from))
			return answerOf([{ records: String(points - Arr.length(Arr.filter(totals, isNew))) }])
		}
		const rows = matching(sql)
		if (sql.includes("argMax")) {
			const cumulative = new Set(
				Arr.map(
					Arr.filter(series, (one) => one.temporality === "Cumulative"),
					(one) => one.fingerprint,
				),
			)
			const latest = new Map<unknown, Readonly<Record<string, unknown>>>()
			for (const { columns } of rows)
				if (cumulative.has(String(columns.series))) latest.set(columns.series, columns)
			return answerOf([...latest.values()])
		}
		if (sql.includes("AS metric,")) {
			return answerOf(
				Arr.map(countBy(Arr.map(rows, (row) => row.metric ?? "")), ([metric, points]) => ({
					metric,
					points: String(points),
				})),
			)
		}
		const slot = / - (\d+), (\d+)\)\) AS slot/.exec(sql)
		if (slot) {
			const unit = sql.includes("unix_milli") ? NANOS : 1n
			const slots = Arr.map(rows, ({ at }) =>
				String((at / unit - BigInt(slot[1] ?? 0)) / BigInt(slot[2] ?? 1)),
			)
			return answerOf(
				Arr.map(countBy(slots), ([name, records]) => ({ slot: name, records: String(records) })),
			)
		}
		if (sql.includes("AS oldest")) {
			const oldest = Arr.reduce(rows, Option.none<bigint>(), (found, { at }) =>
				Option.some(Option.isSome(found) && found.value < at ? found.value : at),
			)
			const unit = sql.includes("unix_milli") ? NANOS : 1n
			return answerOf([
				{ records: String(rows.length), oldest: String(Option.getOrElse(oldest, () => 0n) / unit) },
			])
		}
		if (isOld && sql.includes("toJSONString(scope)")) throw new Error("This version has no column scope")
		// A page of rows. ClickHouse would not answer with rows to anything else.
		if (!/^SELECT (?!.*\b(?:count|min|max|sum)\().* ORDER BY \w+(?:, \w+)+$/.test(sql))
			throw new Error(`This fake does not know the query ${sql}`)
		return answerOf(
			Arr.map(
				Arr.sort(
					rows,
					Order.mapInput(Order.BigInt, (row: Stored) => row.at),
				),
				(row) => (sql.includes("'{}' AS origin") ? { ...row.columns, origin: "{}" } : row.columns),
			),
		)
	}

	const queryRange = (request: VendorFake.VendorFakeRequest) => {
		if (access === "no-sql") {
			return failure(
				403,
				"forbidden",
				"authz_forbidden",
				"subjects are not authorized for requested access",
			)
		}
		const { requestType, compositeQuery } = Schema.decodeSync(Asked)(request.body)
		const [{ spec }] = compositeQuery.queries
		const { columns, rows } = run(spec.query)
		const result =
			requestType === "raw"
				? {
						queryName: spec.name,
						nextCursor: "",
						rows:
							rows.length === 0
								? null
								: Arr.map(rows, (row) => ({ data: Rec.map(row, sanitize) })),
					}
				: {
						queryName: spec.name,
						columns: Arr.map(columns, (name, index) => ({
							name,
							queryName: spec.name,
							aggregationIndex: index,
							meta: {},
							columnType: "group",
						})),
						data: null,
					}
		return success({
			type: requestType,
			data: { results: [result] },
			meta: { rowsScanned: 1, bytesScanned: 1, durationMs: 1 },
		})
	}

	/** Lists come 200 at a time at most. */
	const page = (request: VendorFake.VendorFakeRequest, key: string, rows: ReadonlyArray<unknown>) => {
		const offset = Number(request.search.get("offset") ?? 0)
		const limit = Num.min(200, Number(request.search.get("limit") ?? 20))
		return success({ [key]: rows.slice(offset, offset + limit), total: rows.length })
	}

	const dashboards = [
		dashboard("d1", "Checkout"),
		dashboard("d2", "Old one", true),
		...Arr.makeBy(203, (index) => dashboard(`more-${index}`, `Team ${index}`)),
	]
	const newLists: ReadonlyArray<VendorFake.VendorFakeRoute> = [
		{
			path: "/api/v2/dashboards",
			respond: (request) =>
				access === "no-dashboards"
					? failure(
							403,
							"forbidden",
							"authz_forbidden",
							"subjects are not authorized for requested access",
						)
					: page(request, "dashboards", dashboards),
		},
		{
			path: /^\/api\/v2\/dashboards\/[\w-]+$/,
			respond: ({ path }) =>
				path.endsWith("/d2")
					? failure(
							501,
							"unsupported",
							"dashboard_invalid_data",
							"dashboard d2 is not in v6 schema",
						)
					: success({
							...dashboard(path.split("/").at(-1) ?? "", "Checkout"),
							spec: { display: { name: "Checkout" }, panels },
						}),
		},
		{ path: "/api/v3/rules", respond: (request) => page(request, "rules", [rule("r1", "Many errors")]) },
		{ path: "/api/v2/rules/r1", respond: () => success({ ...rule("r1", "Many errors"), condition }) },
		{
			path: "/api/v2/notification_channels",
			respond: (request) =>
				page(request, "channels", [
					{ id: "c1", name: "team-slack", displayName: "Team Slack", kind: "slack" },
				]),
		},
		{
			path: "/api/v2/saved_views",
			respond: () =>
				success([
					{
						id: "v1",
						name: "slow",
						source: "traces",
						spec: { displayName: "Slow orders", queries: [] },
					},
				]),
		},
		{
			path: "/api/v2/log_pipelines",
			respond: (request) =>
				page(request, "pipelines", [
					{ id: "p1", name: "nginx", displayName: "nginx", state: "enabled", filter: "", spec: {} },
				]),
		},
		{
			path: "/api/v2/metric_reduction_rules",
			respond: () =>
				failure(
					451,
					"license-unavailable",
					"license_unavailable",
					"a valid license is not available",
				),
		},
	]
	/** v0.100: pkg/query-service/app/http_handler.go. */
	const oldLists: ReadonlyArray<VendorFake.VendorFakeRoute> = [
		{
			path: "/api/v1/dashboards",
			respond: () => success([{ id: "d1", locked: false, data: { title: "Checkout", widgets: [] } }]),
		},
		{
			path: "/api/v1/rules",
			respond: () => success({ rules: [{ ...rule("r1", "Many errors"), condition }] }),
		},
		{
			path: "/api/v1/channels",
			respond: () =>
				success([
					{
						id: "c1",
						name: "Team Slack",
						type: "slack",
						data: '{"slack_configs":[{"api_url":"hidden"}]}',
					},
				]),
		},
	]

	const fake = VendorFake.make({
		routes: [
			{ respond: (request) => options.before?.(request) },
			{
				respond: (request) => {
					if (request.headers.get("signoz-api-key") !== API_KEY) {
						return failure(401, "unauthenticated", "unauthenticated", "unauthenticated")
					}
					return access === "expired"
						? failure(401, "unauthenticated", "api_key_expired", "api key has been expired")
						: undefined
				},
			},
			{ method: "POST", path: "/api/v5/query_range", respond: queryRange },
			{
				path: /^\/api\/v2\/(?:log_pipelines|metric_reduction_rules)$/,
				respond: () =>
					isCommunity ? failure(501, "unsupported", "unsupported", "not implemented") : undefined,
			},
			{
				path: "/api/v1/logs/pipelines/latest",
				respond: () =>
					isCommunity ? success({ pipelines: [{ id: "p1", name: "nginx" }] }) : undefined,
			},
			...(isOld ? oldLists : newLists),
			{
				path: "/api/v1/downtime_schedules",
				respond: () =>
					success([
						{
							id: "m1",
							name: "Sunday deploys",
							status: "upcoming",
							kind: "recurring",
							schedule: {},
						},
					]),
			},
			{ path: "/api/v1/route_policies", respond: () => success([]) },
			{
				path: "/api/v1/trace-funnels/list",
				respond: () => success([{ funnel_id: "f1", funnel_name: "Cart to order", steps: [] }]),
			},
			{ respond: webPage },
		],
	})

	/** ClickHouse itself, with a user that may read. */
	const clickhouse = VendorFake.make({
		routes: [
			{
				method: "POST",
				path: "/",
				respond: (request) => {
					if (
						request.headers.get("x-clickhouse-user") !== "reader" ||
						request.headers.get("x-clickhouse-key") !== CLICKHOUSE_PASSWORD
					) {
						return VendorFake.text(
							"Code: 516. DB::Exception: reader: Authentication failed: password is incorrect, or there is no user with such name. (AUTHENTICATION_FAILED)",
							403,
						)
					}
					const sql = / FORMAT JSON$/.exec(request.body)
					if (!sql)
						return VendorFake.text("Code: 62. DB::Exception: Syntax error. (SYNTAX_ERROR)", 400)
					const { columns, rows } = run(request.body.slice(0, sql.index))
					return VendorFake.json({
						meta: Arr.map(columns, (name) => ({ name, type: "String" })),
						data: rows,
						rows: rows.length,
					})
				},
			},
		],
	})

	return {
		handler: (request: Request) => fake.fetch(request),
		clickhouse: (request: Request) => clickhouse.fetch(request),
		calls: fake.calls,
		statements,
	}
}

/** Nanoseconds since 1970 of that hour, `days` days ago. */
export const nanosAgo = (days: number, hour = 12) =>
	BigInt(Num.multiply(Math.floor(Date.now() / DAY_MS) - days, DAY_MS) + Num.multiply(hour, 3_600_000)) *
	NANOS
