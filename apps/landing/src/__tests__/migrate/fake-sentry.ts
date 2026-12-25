/**
 * Sentry's web API as documented on docs.sentry.io/api: `Link` paging with a `results` flag, rate limit
 * headers per endpoint, tables of at most 20 fields and 100 rows, and `{"detail"}` errors.
 */
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { Array as Arr, Order, Record as Rec, Struct } from "effect"

export const TOKEN = "sntrys_test_token_that_must_never_be_printed"
export const ORG = "acme"
const BASE = `/api/0/organizations/${ORG}`

export type Row = Readonly<Record<string, unknown>> & { readonly timestamp: string }

/** A row of the errors table. */
export const errorRow = (at: Date, index: number, fields: Readonly<Record<string, unknown>> = {}): Row => ({
	id: `${at.getTime().toString(16)}${index}`.padStart(32, "0"),
	timestamp: at.toISOString().replace(/\.\d+Z$/, "+00:00"),
	title: `TypeError: Cannot read properties of undefined (reading 'id${index}')`,
	level: "error",
	project: "checkout-api",
	environment: "production",
	release: "checkout@1.4.0",
	trace: "da6caabcd90e45fdb81f6655824a5f88",
	"error.type": ["TypeError"],
	"error.value": [`Cannot read properties of undefined (reading 'id${index}')`],
	"error.handled": [0],
	issue: "CHECKOUT-API-1",
	transaction: "POST /orders",
	"user.id": "550747",
	"http.url": "https://shop.example/orders",
	"http.method": "POST",
	platform: "node",
	...fields,
})

/** A row of the logs table. */
export const logRow = (at: Date, index: number): Row => ({
	id: `log${at.getTime()}${index}`,
	timestamp: at.toISOString().replace(/\.\d+Z$/, "+00:00"),
	timestamp_precise: at.getTime() * 1e6 + 123_000,
	message: `order ${index} accepted`,
	severity: "info",
	project: "web-frontend",
	environment: "production",
	release: null,
	trace: "da6caabcd90e45fdb81f6655824a5f88",
	span_id: "83db1ad17e67dfe7",
	"logger.name": "orders",
})

export const issue = (id: string, fields: Readonly<Record<string, unknown>> = {}) => ({
	annotations: [],
	assignedTo: { type: "user", id: "1", name: "John Doe", email: "john.doe@example.com" },
	count: "150",
	culprit: "POST /orders",
	firstSeen: "2026-11-06T21:19:55Z",
	lastSeen: "2026-12-06T21:19:55Z",
	id,
	level: "error",
	metadata: { type: "TypeError", value: "Cannot read properties of undefined (reading 'id')" },
	numComments: 1,
	permalink: `https://acme.sentry.io/issues/${id}/`,
	project: { id: "2", name: "Checkout", slug: "checkout-api", platform: "node" },
	shortId: `CHECKOUT-API-${id}`,
	status: "unresolved",
	substatus: "ongoing",
	statusDetails: {},
	title: "TypeError: Cannot read properties of undefined (reading 'id')",
	type: "error",
	issueCategory: "error",
	issueType: "error",
	...fields,
})

const latestEvent = {
	eventID: "9999aaaaca8b46d797c23c6077c6ff01",
	platform: "node",
	type: "error",
	dateCreated: "2026-12-06T21:19:55.098086Z",
	tags: [
		{ key: "environment", value: "production" },
		{ key: "level", value: "error" },
	],
	entries: [
		{ type: "breadcrumbs", data: { values: [] } },
		{
			type: "exception",
			data: {
				values: [
					{
						type: "TypeError",
						value: "Cannot read properties of undefined (reading 'id')",
						stacktrace: {
							frames: [
								{
									function: "handle",
									absPath: "/app/server.js",
									filename: "server.js",
									lineNo: 10,
									colNo: 3,
									inApp: true,
								},
								{
									function: "createOrder",
									absPath: "/app/orders.js",
									filename: "orders.js",
									lineNo: 42,
									colNo: 18,
									inApp: true,
								},
							],
						},
					},
				],
			},
		},
	],
}

const project = {
	id: "2",
	slug: "checkout-api",
	name: "Checkout",
	platform: "node",
	firstTransactionEvent: true,
	hasReplays: true,
	hasProfiles: false,
	hasSessions: false,
	hasFeedbacks: false,
	hasTraceMetrics: false,
}

const dashboard = {
	id: "1",
	title: "Checkout",
	dateCreated: "2026-06-20T14:38:03.498574Z",
	prebuiltId: null,
	widgets: [
		{
			id: "658714",
			title: "Errors by release",
			displayType: "line",
			interval: "5m",
			widgetType: "error-events",
			queries: [
				{
					name: "",
					aggregates: ["count()"],
					columns: ["release"],
					conditions: "level:error",
					orderby: "",
				},
			],
		},
	],
}

const detectors = [
	{ id: "123", projectId: "2", name: "Error Monitor", type: "error", enabled: true },
	{
		id: "124",
		projectId: "2",
		name: "Checkout is slow",
		type: "metric_issue",
		enabled: true,
		dataSources: [
			{
				type: "snuba_query_subscription",
				queryObj: { snubaQuery: { aggregate: "avg(span.duration)", timeWindow: 14400 } },
			},
		],
	},
	{
		id: "125",
		projectId: "2",
		name: "shop.example",
		type: "uptime_domain_failure",
		enabled: true,
		dataSources: [
			{ type: "uptime_subscription", queryObj: { url: "https://shop.example", intervalSeconds: 60 } },
		],
	},
]

const detail = (status: number, text: string) => VendorFake.json({ detail: text }, status)

/** One page of a list with Sentry's `Link` header. */
const paged = (
	request: VendorFake.VendorFakeRequest,
	rows: ReadonlyArray<unknown>,
	wrap = (page: unknown) => page,
) => {
	const size = Number(request.search.get("per_page") ?? request.search.get("limit") ?? 100)
	if (size > 100) return detail(400, "Invalid per_page value. Must be between 1 and 100.")
	const from = Number((request.search.get("cursor") ?? "0:0:0").split(":")[1])
	const link = (rel: string, offset: number, hasResults: boolean) =>
		`<https://sentry.io${request.path}?cursor=0:${offset}:0>; rel="${rel}"; results="${hasResults}"; cursor="0:${offset}:0"`
	return VendorFake.json(wrap(rows.slice(from, from + size)), 200, {
		link: `${link("previous", Math.max(0, from - size), from > 0)}, ${link("next", from + size, from + size < rows.length)}`,
	})
}

export const makeFakeSentry = (options: {
	readonly errors?: ReadonlyArray<Row>
	readonly logs?: ReadonlyArray<Row>
	readonly issues?: ReadonlyArray<ReturnType<typeof issue>>
	readonly scopes?: ReadonlyArray<string>
	/** A server from before monitors had a list of their own. */
	readonly isOld?: boolean
	/** Requests per endpoint and second. */
	readonly limit?: number
	/** Answers instead of Sentry, for outages. */
	readonly before?: (request: VendorFake.VendorFakeRequest) => Response | undefined
}) => {
	const scopes = options.scopes ?? ["org:read", "event:read", "alerts:read"]
	const limit = options.limit ?? 1000
	const windows = new Map<string, number>()
	const byTime = Arr.sort(Order.mapInput(Order.String, (row: Row) => row.timestamp))
	const tables = {
		errors: byTime(options.errors ?? []),
		logs: byTime(options.logs ?? []),
	}
	const rowsOf = (dataset: string | null) =>
		dataset === "errors" || dataset === "logs" ? tables[dataset] : []
	let refusals = 0

	/** The user of the token is in no project, so only a request for all of them finds something. */
	const inProjects = <A>(request: VendorFake.VendorFakeRequest, rows: ReadonlyArray<A>) =>
		request.search.get("project") === "-1" ? rows : []

	const table = (request: VendorFake.VendorFakeRequest) => {
		const { search } = request
		const fields = search.getAll("field")
		if (fields.length > 20)
			return detail(400, "You can view up to 20 fields at a time. Please delete some and try again.")
		const period = /^(\d+)d$/.exec(search.get("statsPeriod") ?? "")
		const start = period
			? Date.now() - Number(period[1]) * 86_400_000
			: new Date(`${search.get("start")}Z`).getTime()
		const end = period ? Date.now() : new Date(`${search.get("end")}Z`).getTime()
		if (Number.isNaN(start) || Number.isNaN(end)) return detail(400, "Invalid date range.")
		const rows = Arr.filter(inProjects(request, rowsOf(search.get("dataset"))), (row) => {
			const at = new Date(row.timestamp).getTime()
			return at >= start && at <= end
		})
		if (fields[0] === "count()") {
			return VendorFake.json({
				data: [{ "count()": rows.length }],
				meta: { fields: { "count()": "integer" } },
			})
		}
		const sort = search.get("sort") ?? ""
		if (!Arr.contains(fields, sort.replace(/^-/, "")))
			return detail(400, "Cannot sort by a field that is not selected.")
		const cells = Arr.map(sort.startsWith("-") ? Arr.reverse(rows) : rows, (row) =>
			Rec.fromIterableWith(fields, (field) => [field, row[field] ?? null]),
		)
		return paged(request, cells, (data) => ({ data, meta: { fields: {} } }))
	}

	const needs =
		(scope: string, respond: (request: VendorFake.VendorFakeRequest) => Response) =>
		(request: VendorFake.VendorFakeRequest) =>
			Arr.contains(scopes, scope)
				? respond(request)
				: detail(403, "You do not have permission to perform this action.")

	const fake = VendorFake.make({
		routes: [
			{ respond: (request) => options.before?.(request) },
			{
				respond: (request) =>
					request.authorization === `Bearer ${TOKEN}` ? undefined : detail(401, "Invalid token"),
			},
			{
				respond: (request) =>
					request.path.startsWith(BASE)
						? undefined
						: detail(404, "The requested resource does not exist"),
			},
			{
				// The fixed window of one endpoint. The headers of an answer that passes are set below.
				respond: (request) => {
					const second = Math.floor(Date.now() / 1000)
					const key = `${request.path.replace(/\d+/g, "id")} ${second}`
					const used = (windows.get(key) ?? 0) + 1
					windows.set(key, used)
					if (used <= limit) return undefined
					refusals += 1
					return VendorFake.json(
						{
							detail: `You are attempting to use this endpoint too frequently. Limit is ${limit} requests in 1 seconds`,
						},
						429,
						{
							"x-sentry-rate-limit-remaining": "0",
							"x-sentry-rate-limit-reset": String(second + 1),
						},
					)
				},
			},
			{ path: `${BASE}/projects/`, respond: needs("org:read", (request) => paged(request, [project])) },
			{ path: `${BASE}/events/`, respond: needs("org:read", table) },
			{
				path: `${BASE}/dashboards/`,
				respond: needs("org:read", (request) =>
					paged(request, [
						{ id: "1", title: "Checkout", prebuiltId: null },
						{ id: "2", title: "Frontend overview", prebuiltId: 4 },
					]),
				),
			},
			{ path: /\/dashboards\/\d+\/$/, respond: needs("org:read", () => VendorFake.json(dashboard)) },
			{
				path: `${BASE}/detectors/`,
				respond: needs("alerts:read", (request) =>
					options.isOld
						? detail(404, "The requested resource does not exist")
						: paged(request, inProjects(request, detectors)),
				),
			},
			{
				path: `${BASE}/workflows/`,
				respond: needs("alerts:read", (request) =>
					options.isOld
						? detail(404, "The requested resource does not exist")
						: paged(request, [
								{
									id: "456",
									name: "Notify the team",
									type: "alert",
									enabled: true,
									detectorIds: ["124"],
									actionFilters: [],
								},
							]),
				),
			},
			{
				path: `${BASE}/monitors/`,
				respond: needs("alerts:read", (request) =>
					paged(request, [
						{
							id: "9",
							slug: "nightly-invoices",
							name: "Nightly invoices",
							config: { schedule_type: "crontab", schedule: "0 3 * * *" },
						},
					]),
				),
			},
			{
				path: `${BASE}/issues/`,
				respond: needs("event:read", (request) => {
					const query = request.search.get("query") ?? "is:unresolved"
					const matches = (one: ReturnType<typeof issue>) =>
						query === "is:unresolved"
							? one.status === "unresolved"
							: (one.issueCategory === "error") === (query === "issue.category:error")
					// Without its stats an issue has no count and no dates either.
					const isShort = request.search.get("collapse") === "stats"
					const rows = Arr.map(Arr.filter(options.issues ?? [], matches), (one) =>
						isShort ? Struct.omit(one, ["count", "firstSeen", "lastSeen"]) : one,
					)
					return paged(request, inProjects(request, rows))
				}),
			},
			{ path: /\/issues\/404\/events\/latest\/$/, respond: () => detail(404, "No matching event") },
			{
				path: /\/issues\/\d+\/events\/latest\/$/,
				respond: needs("event:read", () => VendorFake.json(latestEvent)),
			},
			{
				path: /\/issues\/\d+\/notes\/$/,
				respond: needs("event:read", (request) =>
					paged(request, [
						{
							id: "77",
							type: "note",
							user: { id: "1", name: "John Doe", email: "john.doe@example.com" },
							data: { text: "Only happens for guests." },
							dateCreated: "2026-12-05T10:00:00.123456Z",
						},
					]),
				),
			},
		],
	})

	const handler = async (request: Request): Promise<Response> => {
		const response = await fake.fetch(request)
		const second = Math.floor(Date.now() / 1000)
		const used = windows.get(`${new URL(request.url).pathname.replace(/\d+/g, "id")} ${second}`) ?? 0
		response.headers.set("x-sentry-rate-limit-limit", String(limit))
		response.headers.set("x-sentry-rate-limit-remaining", String(Math.max(0, limit - used)))
		response.headers.set("x-sentry-rate-limit-reset", String(second + 1))
		response.headers.set("x-sentry-rate-limit-concurrentlimit", "25")
		response.headers.set("x-sentry-rate-limit-concurrentremaining", "24")
		return response
	}
	return { handler, calls: fake.calls, refusals: () => refusals }
}
