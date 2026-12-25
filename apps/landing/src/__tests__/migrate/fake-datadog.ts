/**
 * Datadog's API as its reference documents it, https://docs.datadoghq.com/api/latest/. The bodies follow
 * the examples there and the recorded answers in the tests of Datadog's own client,
 * https://github.com/DataDog/datadog-api-client-python/tree/master/tests/v2/cassettes. What matters for
 * an export: a cursor on every page that has entries, `X-RateLimit-*` headers on every answer
 * (https://docs.datadoghq.com/api/latest/rate-limits/) and `{"errors": []}` for refusals.
 */
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { Array as Arr, Order, Record as Rec, Schema } from "effect"

export const TOKEN = "ddsat_test_token_that_must_never_be_printed"
export const APP_KEY = "app_key_that_must_never_be_printed"
export const API_KEY = "api_key_that_must_never_be_printed"

export const SCOPES = [
	"logs_read_data",
	"apm_read",
	"metrics_read",
	"timeseries_query",
	"dashboards_read",
	"monitors_read",
	"slos_read",
	"synthetics_read",
	"error_tracking_read",
	"logs_read_config",
	"logs_read_archives",
	"notebooks_read",
	"on_call_read",
	"status_pages_settings_read",
	"usage_read",
]

/** The queries this fake reads: an aggregate over everything, split by tags, as a count, rolled up. */
const METRIC_QUERY =
	/^(avg|sum|min|max|count|p\d+(?:\.\d+)?):([\w.]+)\{\*\}(?: by \{([^{}]+)\})?(\.as_count\(\))?(?:\.rollup\((?:(avg|sum|min|max|count), )?(\d+)\))?$/
/** What each aggregate makes of a value, so that a query with the wrong one gets another number. */
const FACTORS = new Map([
	["avg", 1],
	["sum", 6],
	["min", 0.5],
	["max", 2],
	["count", 8],
])

type Fields = Readonly<Record<string, unknown>>
interface Entry {
	readonly id: string
	readonly type: string
	readonly attributes: Fields
}

/** https://docs.datadoghq.com/api/latest/logs/#search-logs-post */
export const log = (at: Date, index: number, fields: Fields = {}): Entry => ({
	id: `AQAAAYAZ${at.getTime()}-${index}`,
	type: "log",
	attributes: {
		status: "error",
		service: "checkout-api",
		timestamp: at.toISOString(),
		host: "i-0123",
		message: `order ${index} failed`,
		tags: [
			"source:nodejs",
			"env:production",
			"version:1.4.0",
			"team:shop",
			"team:core",
			"constructor:acme",
			"canary",
		],
		attributes: {
			http: { method: "POST", status_code: 500, url_details: { path: "/orders" } },
			network: { client: { ip: "192.0.2.7" } },
			dd: { trace_id: "12174885344805365765", span_id: "17156680518146914707" },
			usr: { id: "42" },
		},
		...fields,
	},
})

/** https://docs.datadoghq.com/api/latest/spans/#search-spans */
export const span = (at: Date, index: number, fields: Fields = {}): Entry => ({
	id: `AYkGun04${at.getTime()}-${index}`,
	type: "spans",
	attributes: {
		custom: {
			duration: 4_218_725,
			env: "production",
			version: "1.4.0",
			language: "python",
			http: { method: "GET", status_code: "200", url: "https://shop.example/orders" },
			span: { kind: "server" },
		},
		start_timestamp: at.toISOString(),
		end_timestamp: new Date(at.getTime() + 4).toISOString(),
		env: "production",
		host: "i-0123",
		operation_name: "flask.request",
		resource_name: "GET /orders",
		retained_by: "diversity_sampling",
		service: "checkout-api",
		single_span: false,
		parent_id: "0",
		span_id: String(12_345_678_901_234n + BigInt(index)),
		trace_id: "da6caabcd90e45fdb81f6655824a5f88",
		status: "ok",
		tags: ["env:production", "team:shop", "source:apm"],
		type: "web",
		...fields,
	},
})

/** https://docs.datadoghq.com/api/latest/error-tracking/ */
export interface FakeIssue {
	readonly id: string
	readonly state: "OPEN" | "ACKNOWLEDGED" | "RESOLVED" | "IGNORED" | "EXCLUDED"
	/** When its errors happened. */
	readonly errors: ReadonlyArray<Date>
}

/** What one metric answers: a series per set of tags, with the same value at each step. That of a rate is its count. */
export interface FakeMetric {
	readonly type: "gauge" | "count" | "rate" | "distribution"
	readonly unit?: string
	readonly series: ReadonlyArray<{ readonly tags: ReadonlyArray<string>; readonly value: number }>
	readonly since: Date
	/** Percentiles are turned off for this distribution. */
	readonly hasNoPercentiles?: boolean
}

const dashboard = {
	id: "5vp-fxm-s4j",
	title: "Checkout",
	url: "/dashboard/5vp-fxm-s4j/checkout",
	layout_type: "ordered",
	template_variables: [{ name: "region", prefix: "aws_region", default: "*" }],
	widgets: [
		{
			id: 1,
			definition: {
				type: "timeseries",
				requests: [
					{
						queries: [
							{
								data_source: "metrics",
								name: "a",
								query: "sum:orders.created{env:production,$region} by {plan}.as_count()",
							},
							{ data_source: "metrics", name: "b", query: "max:queue.size{*}" },
						],
						formulas: [{ formula: "a" }],
					},
				],
			},
		},
	],
}

const monitors = [
	{
		id: 101,
		type: "query alert",
		name: "Checkout is slow",
		query: "avg(last_5m):p95:checkout.time{service:checkout-api} > 2",
		message: "{{#is_alert}}Slow{{/is_alert}} @slack-shop",
		options: { thresholds: { critical: 2 } },
	},
	{
		id: 102,
		type: "query alert",
		name: "Gone",
		query: "avg(last_5m):avg:metric.that.is.gone{*} > 2",
		options: {},
	},
	{ id: 103, type: "synthetics alert", name: "[Synthetics] shop.example", query: "no_query", options: {} },
	{ id: 104, type: "network-path alert", name: "Path to the bank", query: "network-path()", options: {} },
]

const slos = [
	{
		id: "70e82706f4ae56ff8bdd7f02e767f97c",
		name: "Orders work",
		type: "metric",
		thresholds: [{ timeframe: "30d", target: 99.9 }],
		query: {
			numerator: "sum:orders.created{*}.as_count()",
			denominator: "count:checkout.time{*}.as_count()",
		},
	},
]

const tests = [
	{ public_id: "abc-def-123", name: "shop.example", type: "api", subtype: "http", status: "live" },
	{ public_id: "888-nvp-kbw", name: "Buy a shirt", type: "browser", status: "paused" },
]

const usage = {
	start_date: "2026-11-01T00:00:00+00:00",
	apm_host_top99p_sum: 4,
	rum_total_session_count_agg_sum: 1200,
	rum_replay_session_count_agg_sum: 0,
	ci_pipeline_indexed_spans_agg_sum: 30,
	usage: [],
}

const readBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any))
const refused = (status: number, message: string) => VendorFake.json({ errors: [message] }, status)
/** Datadog searches and sorts spans by their end. */
const timeOf = (entry: Entry) =>
	new Date(String(entry.attributes.timestamp ?? entry.attributes.end_timestamp)).getTime()
const lengthOf = (entry: Entry) =>
	timeOf(entry) - new Date(String(entry.attributes.start_timestamp)).getTime()
const byTime = Arr.sort(Order.mapInput(Order.Number, timeOf))

export const makeFakeDatadog = (options: {
	readonly logs?: ReadonlyArray<Entry>
	/** Logs that left the index and are only in Flex. */
	readonly flex?: ReadonlyArray<Entry>
	/** Whether a search in Flex finds the logs of the index too. */
	readonly isFlexForAll?: boolean
	readonly spans?: ReadonlyArray<Entry>
	readonly metrics?: Readonly<Record<string, FakeMetric>>
	readonly issues?: ReadonlyArray<FakeIssue>
	readonly scopes?: ReadonlyArray<string>
	/** Requests per limit and period. */
	readonly limit?: number
	readonly periodSeconds?: number
	/** Answers instead of Datadog, for outages. */
	readonly before?: (request: VendorFake.VendorFakeRequest) => Response | undefined
}) => {
	const scopes = options.scopes ?? SCOPES
	const limit = options.limit ?? 10_000
	const period = options.periodSeconds ?? 1
	const windows = new Map<string, number>()
	const indexed = byTime(options.logs ?? [])
	const flex = byTime([...(options.flex ?? []), ...(options.isFlexForAll ? indexed : [])])
	const spans = byTime(options.spans ?? [])
	const metrics = options.metrics ?? {}
	const others = Arr.filter(
		Object.keys(metrics),
		(name) => !JSON.stringify([dashboard, monitors]).includes(name),
	)
	const shown = {
		...dashboard,
		widgets: [
			...dashboard.widgets,
			...Arr.map(others, (name, index) => ({
				id: index + 2,
				definition: { type: "query_value", requests: [{ q: `avg:${name}{*}` }] },
			})),
		],
	}
	let refusals = 0

	const windowOf = (path: string) => `${path} ${Math.floor(Date.now() / 1000 / period)}`
	/** https://docs.datadoghq.com/api/latest/rate-limits/: the reset is in seconds from now. */
	const limitHeaders = (path: string) => ({
		"x-ratelimit-limit": String(limit),
		"x-ratelimit-period": String(period),
		"x-ratelimit-remaining": String(Math.max(0, limit - (windows.get(windowOf(path)) ?? 0))),
		"x-ratelimit-reset": String(Math.ceil(period - ((Date.now() / 1000) % period))),
		"x-ratelimit-name": path.slice(1).replaceAll("/", "_"),
	})

	const within = (
		entries: ReadonlyArray<Entry>,
		filter: { readonly from: string; readonly to: string; readonly query: string },
	) => {
		// Of the search syntax it knows "everything" and "longer than".
		const longer = filter.query === "*" ? "-1" : /^@duration:>(\d+)$/.exec(filter.query)?.[1]
		if (longer === undefined) throw new Error(`This fake can't search for ${filter.query}`)
		return Arr.filter(
			entries,
			(entry) =>
				(filter.query === "*" || lengthOf(entry) * 1e6 > Number(longer)) &&
				timeOf(entry) >= new Date(filter.from).getTime() &&
				timeOf(entry) <= new Date(filter.to).getTime(),
		)
	}

	const search = (
		entries: ReadonlyArray<Entry>,
		most: number,
		{ filter, page, sort }: ReturnType<typeof readBody>,
	) => {
		if (page.limit > most) return refused(400, `page.limit must be at most ${most}`)
		if (!/^-?timestamp$/.test(sort)) return refused(400, "This fake only sorts by timestamp")
		const found = sort.startsWith("-") ? Arr.reverse(within(entries, filter)) : within(entries, filter)
		const from = page.cursor ? Number(atob(page.cursor)) : 0
		const data = found.slice(from, from + page.limit)
		// The cursor comes with every page that has entries, also with the last one.
		return VendorFake.json(
			data.length === 0
				? { data: [] }
				: { data, meta: { status: "done", page: { after: btoa(String(from + data.length)) } } },
		)
	}
	const tierOf = (tier: unknown) => (tier === "flex" ? flex : indexed)

	const needs =
		(scope: string, respond: (request: VendorFake.VendorFakeRequest) => Response) =>
		(request: VendorFake.VendorFakeRequest) =>
			Arr.contains(scopes, scope) ? respond(request) : refused(403, "Forbidden")

	const paged = (
		request: VendorFake.VendorFakeRequest,
		entries: ReadonlyArray<unknown>,
		size: string,
		start: (size: number) => number,
	) => {
		const length = Number(request.search.get(size))
		return entries.slice(start(length), start(length) + length)
	}
	const numberOf = (request: VendorFake.VendorFakeRequest, name: string) =>
		Number(request.search.get(name) ?? 0)

	/** https://docs.datadoghq.com/api/latest/metrics/#query-timeseries-data-across-multiple-products */
	const timeseries = (request: VendorFake.VendorFakeRequest) => {
		const { from, to, interval, queries } = readBody(request.body).data.attributes
		const read = METRIC_QUERY.exec(queries[0].query)
		if (read === null) return refused(400, `Error parsing query: ${queries[0].query}`)
		const [, aggregate = "", name = "", by, asCount, method, rollup] = read
		// A rollup in the query wins over the interval.
		const every = rollup === undefined ? interval : Number(rollup) * 1000
		if ((to - from) / every > 1500) return refused(400, "Too many points")
		const metric = metrics[name]
		const isPercentile = /^p\d/.test(aggregate)
		if (
			metric !== undefined &&
			isPercentile &&
			(metric.type !== "distribution" || metric.hasNoPercentiles)
		) {
			return refused(400, `Percentiles are not enabled for ${name}`)
		}
		const times = Arr.map(Arr.range(0, Math.ceil((to - from) / every) - 1), (step) => from + step * every)
		const series = metric === undefined ? [] : metric.series
		// Without as_count() a rate is per second.
		const seconds = metric?.type === "rate" && asCount === undefined ? every / 1000 : 1
		// The value of a series is the sum of its interval for counts and rates, else the average.
		const own = metric?.type === "gauge" || metric?.type === "distribution" ? "avg" : "sum"
		const factorOf = (used = own) => (FACTORS.get(used) ?? 1) / (FACTORS.get(own) ?? 1)
		const factor = factorOf(aggregate) * factorOf(method)
		const tagsFor = (tags: ReadonlyArray<string>) =>
			Arr.map(
				by?.split(",") ?? [],
				(key) => tags.find((tag) => tag.startsWith(`${key}:`)) ?? `${key}:N/A`,
			)
		return VendorFake.json({
			data: {
				id: "0",
				type: "timeseries_response",
				attributes: {
					series: Arr.map(series, ({ tags }) => ({
						group_tags: tagsFor(tags),
						query_index: 0,
						unit: metric?.unit
							? [{ family: "time", name: metric.unit, scale_factor: 1 }, null]
							: null,
					})),
					times,
					values: Arr.map(series, ({ value }) =>
						// A point on every tenth step, nothing in between.
						Arr.map(times, (time, step) =>
							time >= (metric?.since.getTime() ?? 0) && (step % 10 === 0 || every > 60_000)
								? (value * factor) / seconds
								: null,
						),
					),
				},
			},
		})
	}

	const issuePath = /^\/api\/v2\/error-tracking\/issues\/([^/]+)$/
	const issueBody = (found: FakeIssue) => ({
		data: {
			id: found.id,
			type: "issue",
			attributes: {
				error_type: "builtins.TypeError",
				error_message: "object of type 'NoneType' has no len()",
				first_seen: found.errors[0]?.getTime(),
				last_seen: found.errors.at(-1)?.getTime(),
				is_crash: false,
				service: "checkout-api",
				state: found.state,
			},
			relationships: { assignee: { data: { id: "user-1", type: "user" } } },
		},
		included: [
			{ id: "user-1", type: "user", attributes: { email: "john.doe@example.com", name: "John Doe" } },
			{
				id: "AwAAAZ",
				type: "error_tracking_issue_sample",
				attributes: {
					biases: ["latest"],
					data_source: "APM",
					event: {
						custom: {
							error: {
								stack: 'Traceback (most recent call last):\n  File "/app/orders.py", line 42',
							},
						},
					},
				},
			},
		],
	})

	const fake = VendorFake.make({
		routes: [
			{ respond: (request) => options.before?.(request) },
			{
				// https://docs.datadoghq.com/account_management/service-access-tokens/
				respond: ({ authorization, headers }) =>
					authorization === `Bearer ${TOKEN}` ||
					(headers.get("dd-api-key") === API_KEY && headers.get("dd-application-key") === APP_KEY)
						? undefined
						: refused(403, "Forbidden"),
			},
			{
				respond: (request) => {
					const key = windowOf(request.path)
					const used = (windows.get(key) ?? 0) + 1
					windows.set(key, used)
					if (used <= limit) return undefined
					refusals += 1
					return refused(429, "Rate limit of requests reached. Please try again later.")
				},
			},
			{
				path: "/api/v2/logs/events/search",
				respond: needs("logs_read_data", ({ body }) => {
					const asked = readBody(body)
					return search(tierOf(asked.filter.storage_tier), 5000, asked)
				}),
			},
			{
				path: "/api/v2/logs/analytics/aggregate",
				respond: needs("logs_read_data", ({ body }) => {
					const { filter } = readBody(body)
					const found = within(tierOf(filter.storage_tier), filter).length
					// Without a match there is no bucket at all.
					return VendorFake.json({
						meta: { status: "done" },
						data: { buckets: found === 0 ? [] : [{ by: {}, computes: { c0: found } }] },
					})
				}),
			},
			{
				path: "/api/v2/spans/events/search",
				respond: needs("apm_read", ({ body }) => search(spans, 1000, readBody(body).data.attributes)),
			},
			{
				path: "/api/v2/spans/analytics/aggregate",
				respond: needs("apm_read", ({ body }) =>
					VendorFake.json({
						data: [
							{
								type: "bucket",
								id: "6e46dab5",
								attributes: {
									by: {},
									compute: {
										c0: within(spans, readBody(body).data.attributes.filter).length,
									},
								},
							},
						],
						meta: { status: "done" },
					}),
				),
			},
			{
				path: "/api/v2/metrics/metadata",
				respond: needs("metrics_read", (request) =>
					VendorFake.json({
						data: Arr.map(
							Arr.filter(
								(request.search.get("filter[metric_name]") ?? "").split(","),
								(name) => metrics[name] !== undefined,
							),
							(id) => ({
								id,
								type: "metric_metadata",
								attributes: { metric_type: metrics[id]?.type, unit: null, per_unit: null },
							}),
						),
					}),
				),
			},
			{ path: "/api/v2/query/timeseries", respond: needs("timeseries_query", timeseries) },
			{
				path: "/api/v1/dashboard",
				respond: needs("dashboards_read", (request) =>
					VendorFake.json({
						dashboards: paged(
							request,
							[{ id: dashboard.id, title: dashboard.title, url: dashboard.url }],
							"count",
							() => numberOf(request, "start"),
						),
					}),
				),
			},
			{
				path: `/api/v1/dashboard/${dashboard.id}`,
				respond: needs("dashboards_read", () => VendorFake.json(shown)),
			},
			{
				path: "/api/v1/monitor",
				respond: needs("monitors_read", (request) =>
					VendorFake.json(
						paged(request, monitors, "page_size", (size) => numberOf(request, "page") * size),
					),
				),
			},
			{
				path: "/api/v1/slo",
				respond: needs("slos_read", (request) =>
					VendorFake.json({
						data: paged(request, slos, "limit", () => numberOf(request, "offset")),
						errors: [],
					}),
				),
			},
			{
				path: "/api/v1/synthetics/tests",
				respond: needs("synthetics_read", (request) =>
					VendorFake.json({
						tests: paged(
							request,
							tests,
							"page_size",
							(size) => numberOf(request, "page_number") * size,
						),
						total: tests.length,
					}),
				),
			},
			{
				path: "/api/v2/error-tracking/issues/search",
				respond: needs("error_tracking_read", ({ body }) => {
					const { from, to, states } = readBody(body).data.attributes
					const found = Arr.flatMap(options.issues ?? [], ({ id, state, errors }) => {
						const count = Arr.filter(
							errors,
							(at) => at.getTime() >= from && at.getTime() < to,
						).length
						return count > 0 && Arr.contains(states, state)
							? [
									{
										id,
										type: "error_tracking_search_result",
										attributes: { total_count: count },
									},
								]
							: []
					})
					return VendorFake.json({ data: Arr.take(found, 100) })
				}),
			},
			{
				path: issuePath,
				respond: needs("error_tracking_read", ({ path }) => {
					const id = issuePath.exec(path)?.[1]
					const found = options.issues?.find((one) => one.id === id)
					return found ? VendorFake.json(issueBody(found)) : refused(404, "Not found")
				}),
			},
			{
				path: "/api/v2/on-call/schedules",
				respond: needs("on_call_read", (request) =>
					VendorFake.json({
						data: paged(
							request,
							[{ id: "3653d3c6", type: "schedules", attributes: { name: "Primary" } }],
							"page[size]",
							(size) => numberOf(request, "page[number]") * size,
						),
					}),
				),
			},
			{
				path: "/api/v2/on-call/escalation-policies",
				respond: needs("on_call_read", () => VendorFake.json({ data: [] })),
			},
			{
				path: "/api/v2/statuspages",
				respond: needs("status_pages_settings_read", () => VendorFake.json({ data: [] })),
			},
			{
				path: "/api/v1/logs/config/pipelines",
				respond: needs("logs_read_config", () =>
					VendorFake.json([
						{ id: "p1", name: "Orders", is_read_only: false, processors: [] },
						{ id: "p2", name: "NGINX", is_read_only: true, processors: [] },
					]),
				),
			},
			{
				path: "/api/v2/logs/config/archives",
				respond: needs("logs_read_archives", () =>
					VendorFake.json({
						data: [
							{
								id: "a1",
								type: "archives",
								attributes: {
									name: "All logs",
									query: "*",
									destination: { type: "s3", bucket: "acme-logs" },
								},
							},
						],
					}),
				),
			},
			{
				path: "/api/v1/notebooks",
				respond: needs("notebooks_read", (request) =>
					VendorFake.json({
						data: paged(
							request,
							[{ id: 4758632, type: "notebooks", attributes: { name: "Outage", cells: [] } }],
							"count",
							() => numberOf(request, "start"),
						),
					}),
				),
			},
			{ path: "/api/v1/usage/summary", respond: needs("usage_read", () => VendorFake.json(usage)) },
		],
	})

	const handler = async (request: Request): Promise<Response> => {
		const response = await fake.fetch(request)
		for (const [name, value] of Rec.toEntries(limitHeaders(new URL(request.url).pathname))) {
			response.headers.set(name, value)
		}
		return response
	}
	return { handler, calls: fake.calls, refusals: () => refusals }
}
