/**
 * PostHog's private API as documented:
 * - keys, limits, errors and paging: https://posthog.com/docs/api
 * - exports of events: https://posthog.com/docs/data-pipelines/file-download-exports
 * - columns of an exported file: https://posthog.com/docs/data-pipelines/batch-exports/s3#models
 * - SQL: https://posthog.com/docs/api/queries
 * - error tracking, logs, traces and the lists: https://us.posthog.com/api/schema/
 */
import { gzipSync } from "node:zlib"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { Array as Arr, Order, Record as Rec } from "effect"

export const TOKEN = "phx_test_key_that_must_never_be_printed"
export const PROJECT = "4711"
const BASE = `/api/projects/${PROJECT}/`
const SIGNATURE = "X-Amz-Signature=signed-address-that-must-never-be-printed"

type Properties = Readonly<Record<string, unknown>>

export interface FakeEvent {
	readonly uuid: string
	readonly event: string
	readonly at: Date
	/** When it reached PostHog. Exports go by this time, not by `at`. */
	readonly arrived: Date
	readonly distinctId: string
	readonly properties: Properties
}

export const uuidOf = (index: number) =>
	`01991f2e-5f8e-7c1a-${((index * 7919) % 65_536).toString(16).padStart(4, "0")}-${index.toString(16).padStart(12, "0")}`

export const event = (
	index: number,
	at: Date,
	fields: Partial<Omit<FakeEvent, "uuid" | "at">> = {},
): FakeEvent => ({
	uuid: uuidOf(index),
	event: "order placed",
	at,
	arrived: at,
	distinctId: "user_7",
	properties: { $lib: "posthog-node", plan: "pro", items: 2 },
	...fields,
})

export const log = (index: number, at: Date) => ({
	uuid: uuidOf(index),
	timestamp: at.toISOString().replace("Z", "+00:00"),
	observed_timestamp: at.toISOString(),
	body: `order ${index} accepted`,
	severity_text: "INFO",
	severity_number: 9,
	level: "INFO",
	trace_id: "DA6CAABCD90E45FDB81F6655824A5F88",
	span_id: "0000000000000000",
	attributes: { "http.method": "POST" },
	resource_attributes: { "service.name": "checkout-api", "deployment.environment": "production" },
	event_name: "",
	instrumentation_scope: "orders",
	resource_fingerprint: "1",
	live_logs_checkpoint: null,
})

export const span = (index: number, at: Date) => ({
	uuid: uuidOf(index),
	timestamp: at.toISOString(),
	end_time: at.toISOString(),
	trace_id: "DA6CAABCD90E45FDB81F6655824A5F88",
	span_id: (index + 1).toString(16).toUpperCase().padStart(16, "0"),
	parent_span_id: index === 0 ? "" : "0000000000000001",
	name: "POST /orders",
	kind: 2,
	service_name: "checkout-api",
	status_code: 2,
	duration_nano: 12_500_000,
	is_root_span: index === 0,
	matched_filter: 1,
	attributes: { "http.route": "/orders" },
	resource_attributes: { "service.name": "checkout-api" },
	events: [
		{
			name: "exception",
			timestamp: at.toISOString(),
			attributes: { "exception.type": "TypeError", "exception.message": "id of undefined" },
		},
	],
})

export const issue = (id: string, fields: Properties = {}) => ({
	id,
	name: "TypeError",
	description: "Cannot read properties of undefined (reading 'id')",
	status: "active",
	severity: "high",
	first_seen: "2026-11-06T21:19:55Z",
	last_seen: "2026-12-06T21:19:55Z",
	library: "web",
	source: "orders.js",
	assignee: { id: 1, type: "user" },
	aggregations: { occurrences: 150, users: 12, sessions: 14 },
	...fields,
})

const frame = (resolved_name: string, source: string, line: number) => ({
	mangled_name: "a",
	resolved_name,
	source,
	line,
	column: 3,
	in_app: true,
	lang: "javascript",
})

const latestEvent = {
	uuid: uuidOf(1),
	distinct_id: "user_7",
	timestamp: "2026-12-06T21:19:55Z",
	properties: {
		$exception_list: [
			{
				type: "TypeError",
				value: "Cannot read properties of undefined (reading 'id')",
				mechanism: { handled: false },
				stacktrace: {
					type: "resolved",
					frames: [frame("handle", "server.js", 10), frame("createOrder", "orders.js", 42)],
				},
			},
		],
	},
}

/** Every error has this form. */
const failure = (
	status: number,
	type: string,
	code: string,
	detail: string,
	headers: Readonly<Record<string, string>> = {},
) => VendorFake.json({ type, code, detail, attr: null }, status, headers)
const notFound = () => failure(404, "invalid_request", "not_found", "Not found.")

const trends = {
	kind: "InsightVizNode",
	source: { kind: "TrendsQuery", series: [{ event: "order placed" }] },
}

/** Lists with `limit` and `offset`, by path and with the scope each needs. */
const LISTS = {
	"dashboards/": {
		scope: "dashboard:read",
		// More than one page.
		rows: Arr.makeBy(101, (index) => ({ id: index + 1, name: `Dashboard ${index + 1}`, deleted: false })),
	},
	"insights/": {
		scope: "insight:read",
		rows: [
			{ id: 8, short_id: "onBoard1", name: "Orders", dashboard_tiles: [{ id: 1, dashboard_id: 1 }] },
			{ id: 9, short_id: "alone111", name: "", derived_name: "Order count", dashboard_tiles: [] },
		],
	},
	"alerts/": {
		scope: "alert:read",
		rows: [
			{
				id: "0192-alert",
				name: "Fewer orders",
				insight: { id: 8, short_id: "onBoard1" },
				condition: { type: "absolute_value" },
				threshold: { configuration: { type: "absolute", bounds: { lower: 10 } } },
				calculation_interval: "daily",
				enabled: true,
			},
		],
	},
	"logs/alerts/": {
		scope: "logs:read",
		rows: [{ id: "0193-logs", name: "Many errors", threshold_count: 100 }],
	},
	"feature_flags/": {
		scope: "feature_flag:read",
		rows: [
			{ id: 1, key: "new-checkout" },
			{ id: 2, key: "dark" },
		],
	},
	"experiments/": { scope: "experiment:read", rows: [] },
	"surveys/": { scope: "survey:read", rows: [{ id: "s1", name: "NPS" }] },
	"cohorts/": { scope: "cohort:read", rows: [{ id: 1, name: "Buyers" }] },
	"actions/": { scope: "action:read", rows: [] },
	"notebooks/": { scope: "notebook:read", rows: [] },
	"hog_functions/": {
		scope: "hog_function:read",
		rows: [
			{ id: "f1", type: "destination", name: "Webhook", filters: {} },
			{
				id: "f2",
				type: "internal_destination",
				name: "New issue to Slack",
				filters: { events: [{ id: "$error_tracking_issue_created", type: "events" }] },
			},
			{
				id: "f3",
				type: "internal_destination",
				name: "Activity log",
				filters: { events: [{ id: "$activity" }] },
			},
		],
	},
	"file_download_batch_exports/": { scope: "batch_export:read", rows: [] },
	"error_tracking/issues/": { scope: "error_tracking:read", rows: [] },
}

export const SCOPES = [
	...new Set(Arr.map(Object.values(LISTS), ({ scope }) => scope)),
	"project:read",
	"query:read",
	"batch_export:write",
	"tracing:read",
	"metrics:read",
	"session_recording:read",
]

const DAY_MS = 86_400_000
const isTaken = (name: string) =>
	!name.startsWith("$") || Arr.contains(["$pageview", "$screen", "$identify", "$groupidentify"], name)

export const makeFakePosthog = (options: {
	readonly events?: ReadonlyArray<FakeEvent>
	readonly logs?: ReadonlyArray<ReturnType<typeof log>>
	readonly spans?: ReadonlyArray<ReturnType<typeof span>>
	readonly issues?: ReadonlyArray<ReturnType<typeof issue>>
	readonly scopes?: ReadonlyArray<string>
	readonly rowsPerFile?: number
	/** The status an export ends with. */
	readonly ends?: "Completed" | "Failed"
	/** How often an export is asked for before it is ready. */
	readonly runningPolls?: number
	/** Every nth request is refused for its rate once. */
	readonly refuseEvery?: number
	/** The first downloads that break off in the middle. */
	readonly brokenDownloads?: number
	/** This row of every file is no JSON. */
	readonly brokenRow?: number
}) => {
	const events = options.events ?? []
	const scopes = options.scopes ?? SCOPES
	const runs = new Map<
		string,
		{ polls: number; readonly rows: number; readonly files: ReadonlyArray<Buffer> }
	>()
	const intervals: Array<string> = []
	let requests = 0
	let refusals = 0
	let broken = options.brokenDownloads ?? 0
	let leaks = 0

	const needs =
		(scope: string, respond: (request: VendorFake.VendorFakeRequest) => Response) =>
		(request: VendorFake.VendorFakeRequest) =>
			Arr.contains(scopes, scope)
				? respond(request)
				: failure(
						403,
						"authentication_error",
						"permission_denied",
						`API key missing required scope '${scope}'`,
					)

	/** Answers the questions the adapter asks. Anything else fails the test. */
	const query = (request: VendorFake.VendorFakeRequest) => {
		const sql: string = JSON.parse(request.body).query.query
		if (sql === "SELECT 1") return VendorFake.json({ results: [[1]] })
		const bounds = Arr.map([...sql.matchAll(/toDateTime64\('([^']+)', 3, 'UTC'\)/g)], ([, text]) =>
			new Date(`${text?.replace(" ", "T")}Z`).getTime(),
		)
		const [start = 0, end = Date.now()] = bounds
		const rows = Arr.filter(
			events,
			({ at, event: name }) =>
				at.getTime() >= start && at.getTime() < end && isTaken(name) !== sql.includes("AND NOT (NOT"),
		)
		const distinct = (group: ReadonlyArray<FakeEvent>) => new Set(Arr.map(group, (row) => row.uuid)).size
		const grouped = (keyOf: (row: FakeEvent) => string) => {
			const isDistinct = sql.includes("count(DISTINCT uuid)")
			const counts = Rec.map(Arr.groupBy(rows, keyOf), (group) =>
				isDistinct ? distinct(group) : group.length,
			)
			return VendorFake.json({ results: Rec.toEntries(counts).sort(([, a], [, b]) => b - a) })
		}
		if (sql.includes("GROUP BY event")) return grouped((row) => row.event)
		if (sql.includes("GROUP BY day")) return grouped((row) => row.arrived.toISOString().slice(0, 10))
		if (sql.startsWith("SELECT count(DISTINCT uuid)"))
			return VendorFake.json({ results: [[distinct(rows)]] })
		if (sql.startsWith("SELECT count(), toString(min(timestamp))")) {
			const oldest = Math.min(...Arr.map(rows, ({ at }) => at.getTime()))
			const text =
				rows.length === 0 ? "" : new Date(oldest).toISOString().slice(0, 23).replace("T", " ")
			return VendorFake.json({ results: [[rows.length, text]] })
		}
		return failure(400, "validation_error", "invalid", `Unknown query ${sql}`)
	}

	const startExport = (request: VendorFake.VendorFakeRequest) => {
		const body = JSON.parse(request.body)
		if (!body.model) return failure(400, "validation_error", "required", "This field is required.")
		const start = new Date(body.data_interval_start).getTime()
		const end = new Date(body.data_interval_end).getTime()
		if (end > Date.now())
			return failure(400, "validation_error", "invalid_input", "The end is in the future")
		if (end - start > 7 * DAY_MS)
			return failure(400, "validation_error", "invalid_input", "interval range too big")
		intervals.push(body.data_interval_start.slice(0, 10))
		const rows = Arr.map(
			Arr.sort(
				Arr.filter(
					events,
					({ arrived, event: name }) =>
						arrived.getTime() >= start && arrived.getTime() < end && !body.exclude.includes(name),
				),
				Order.mapInput(Order.Number, (row: FakeEvent) => row.arrived.getTime()),
			),
			(row) =>
				JSON.stringify({
					uuid: row.uuid,
					team_id: Number(PROJECT),
					timestamp: row.at.toISOString().replace("Z", "000+00:00"),
					_inserted_at: row.arrived.toISOString().replace("Z", "+00:00"),
					created_at: row.arrived.toISOString().replace("Z", "+00:00"),
					event: row.event,
					properties: row.properties,
					distinct_id: row.distinctId,
					person_properties: { email: "jane@example.com" },
					person_id: "0190-person",
				}),
		)
		const id = `run-${runs.size}`
		runs.set(id, {
			polls: 0,
			rows: rows.length,
			files: Arr.map(Arr.chunksOf(rows, options.rowsPerFile ?? 1000), (chunk) =>
				gzipSync(
					Arr.join(
						Arr.map(chunk, (row, index) =>
							index === options.brokenRow ? `${row.slice(1)}\n` : `${row}\n`,
						),
						"",
					),
				),
			),
		})
		return VendorFake.json({ id }, 202)
	}

	const pollExport = (request: VendorFake.VendorFakeRequest) => {
		const run = runs.get(request.path.split("/").at(-2) ?? "")
		if (run === undefined) return notFound()
		run.polls += 1
		if (run.polls <= (options.runningPolls ?? 1)) return VendorFake.json({ status: "Running" })
		return VendorFake.json(
			options.ends === "Failed"
				? { status: "Failed", error: "The export ran out of memory" }
				: {
						status: "Completed",
						files: Arr.map(run.files, (_, index) => String(index)),
						records_completed: run.rows,
					},
		)
	}

	const storage = (request: VendorFake.VendorFakeRequest) => {
		if (request.authorization !== null) leaks += 1
		const [, , run = "", file = ""] = request.path.split("/")
		const bytes = runs.get(run)?.files[Number(file)]
		if (bytes === undefined || request.search.size === 0) return new Response("<Error/>", { status: 403 })
		broken -= 1
		const sent = broken >= 0 ? bytes.subarray(0, Math.floor(bytes.length / 2)) : bytes
		return new Response(new Uint8Array(sent), { headers: { "content-type": "application/octet-stream" } })
	}

	/** Pages by a cursor of time and id. */
	const telemetry =
		(rows: ReadonlyArray<{ readonly uuid: string; readonly timestamp: string }>, max: number) =>
		(request: VendorFake.VendorFakeRequest) => {
			const { dateRange, limit, after } = JSON.parse(request.body).query
			const keyOf = (row: { readonly uuid: string; readonly timestamp: string }) =>
				`${new Date(row.timestamp).toISOString()} ${row.uuid}`
			const wanted = Arr.filter(
				Arr.sort(rows, Order.mapInput(Order.String, keyOf)),
				(row) =>
					new Date(row.timestamp) >= new Date(dateRange.date_from) &&
					new Date(row.timestamp) < new Date(dateRange.date_to) &&
					(after === undefined || keyOf(row) > atob(after)),
			)
			if (request.path.endsWith("/count/")) return VendorFake.json({ count: wanted.length })
			const results = wanted.slice(0, Math.min(limit, max))
			const last = results.at(-1)
			const hasMore = wanted.length > results.length
			return VendorFake.json({
				results,
				hasMore,
				nextCursor: hasMore && last ? btoa(keyOf(last)) : null,
			})
		}

	const issuesPage = (request: VendorFake.VendorFakeRequest) => {
		const { limit, offset, status } = JSON.parse(request.body)
		const wanted = Arr.filter(options.issues ?? [], (one) => status === "all" || one.status === status)
		const hasMore = wanted.length > offset + limit
		return VendorFake.json({
			results: wanted.slice(offset, offset + limit),
			hasMore,
			limit,
			offset,
			...(hasMore ? { nextOffset: offset + limit } : undefined),
		})
	}

	const list =
		(rows: ReadonlyArray<Readonly<Record<string, unknown>>>) =>
		(request: VendorFake.VendorFakeRequest) => {
			const type = request.search.get("type")
			const wanted = Arr.filter(rows, (row) => type === null || row.type === type)
			const limit = Number(request.search.get("limit") ?? 100)
			const offset = Number(request.search.get("offset") ?? 0)
			const next = new URL(request.url)
			next.searchParams.set("offset", String(offset + limit))
			return VendorFake.json({
				count: wanted.length,
				next: wanted.length > offset + limit ? next.href : null,
				previous: null,
				results: wanted.slice(offset, offset + limit),
			})
		}

	const fake = VendorFake.make({
		routes: [
			{ path: /^\/storage\//, respond: storage },
			{
				respond: (request) =>
					request.authorization === `Bearer ${TOKEN}`
						? undefined
						: failure(
								401,
								"authentication_error",
								"invalid_personal_api_key",
								"Invalid Personal API key.",
							),
			},
			{
				respond: () => {
					requests += 1
					if (options.refuseEvery === undefined || requests % options.refuseEvery !== 0)
						return undefined
					refusals += 1
					return failure(
						429,
						"throttled_error",
						"throttled",
						"Request was throttled. Expected available in 1 second.",
						{ "retry-after": "1" },
					)
				},
			},
			{ respond: (request) => (request.path.startsWith(BASE) ? undefined : notFound()) },
			{
				path: BASE,
				respond: needs("project:read", () => VendorFake.json({ id: Number(PROJECT), name: "Shop" })),
			},
			{ method: "POST", path: `${BASE}query/`, respond: needs("query:read", query) },
			{
				method: "POST",
				path: `${BASE}file_download_batch_exports/`,
				respond: needs("batch_export:write", startExport),
			},
			{
				path: /file_download_batch_exports\/run-\d+\/download\/\d+\/$/,
				respond: needs("batch_export:read", (request) => {
					const [file, , run] = request.path.split("/").toReversed().slice(1)
					return new Response(null, {
						status: 302,
						headers: {
							location: `http://${request.headers.get("host")}/storage/${run}/${file}?${SIGNATURE}`,
						},
					})
				}),
			},
			{
				path: /file_download_batch_exports\/run-\d+\/$/,
				respond: needs("batch_export:read", pollExport),
			},
			{
				method: "POST",
				path: `${BASE}error_tracking/query/issues/`,
				respond: needs("error_tracking:read", issuesPage),
			},
			{
				method: "POST",
				path: `${BASE}error_tracking/query/issue_events/`,
				respond: needs("error_tracking:read", (request) =>
					VendorFake.json({
						results: JSON.parse(request.body).issueId === "gone" ? [] : [latestEvent],
						hasMore: false,
						limit: 1,
						offset: 0,
					}),
				),
			},
			{
				path: `${BASE}logs/has_logs/`,
				respond: needs("logs:read", () => VendorFake.json({ hasLogs: options.logs !== undefined })),
			},
			{
				path: /\/logs\/(query|count)\/$/,
				respond: needs("logs:read", telemetry(options.logs ?? [], 2000)),
			},
			{
				path: `${BASE}tracing/spans/has_spans/`,
				respond: needs("tracing:read", () =>
					VendorFake.json({ hasSpans: options.spans !== undefined }),
				),
			},
			{
				path: /\/tracing\/spans\/(query|count)\/$/,
				respond: needs("tracing:read", telemetry(options.spans ?? [], 1000)),
			},
			{
				path: `${BASE}metrics/has_metrics/`,
				respond: needs("metrics:read", () =>
					VendorFake.json({ hasMetrics: true, hasDerivedSources: true, hasDerivedMetrics: false }),
				),
			},
			{
				path: `${BASE}session_recordings/`,
				respond: needs("session_recording:read", () =>
					VendorFake.json({ results: [{ id: "0191-recording" }], has_next: true, version: 4 }),
				),
			},
			{
				path: /\/dashboards\/\d+\/$/,
				respond: needs("dashboard:read", () =>
					VendorFake.json({
						id: 1,
						name: "Shop",
						tiles: [{ insight: { query: trends, result: [{ count: 7 }] } }],
					}),
				),
			},
			{
				path: /\/insights\/\d+\/$/,
				respond: needs("insight:read", () =>
					VendorFake.json({ id: 9, query: trends, result: [{ count: 7 }] }),
				),
			},
			...Arr.map(Object.entries(LISTS), ([path, { scope, rows }]) => ({
				method: "GET",
				path: `${BASE}${path}`,
				respond: needs(scope, list(rows)),
			})),
		],
	})
	return {
		handler: (request: Request) => fake.fetch(request),
		/** The days exports were started for. */
		intervals,
		refusals: () => refusals,
		/** Requests to the storage that carried the key. */
		leaks: () => leaks,
	}
}
