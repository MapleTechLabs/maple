import { fmtMetricTs } from "@maple/backend-core/warehouse/metric-rows"
import { Array as Arr, DateTime, Number as Num } from "effect"
import {
	type LogRow,
	makeLogRow,
	makeTraceRow,
	resourceAttrs,
	spanIdHex,
	type TraceRow,
	traceIdHex,
} from "./fixtures"

export const DEMO_USER = { id: "user_demo_ada", name: "Ada Demo", email: "ada@acme.example" } as const
export const DEMO_GROUP_ID = "acme"

// Above what the user page reads at once (100 requests, 200 logs, 200 events), so each table is cut off.
const REQUESTS = 120
const EVENTS = 240
const SESSIONS = 4

const HOST = "app.demo-shop.dev"
const VISITOR_ID = "v_demo_ada"
const PAGES = ["/dashboards", "/explore", "/docs", "/billing"] as const

/** The last one names no route, as an SDK without router support does. */
const OPERATIONS = [
	{ method: "GET", route: "/api/orders" },
	{ method: "GET", route: "/api/users/:id" },
	{ method: "POST", route: "/api/orders" },
	{ method: "GET", route: "/api/products" },
	{ method: "GET", route: "" },
] as const

const every = (index: number, n: number) => Num.remainder(index, n) === Num.decrement(n)

/** One identified user of one group: requests (some failed), two logs per request, events and sessions. */
export const generateDemoUserRows = (input: {
	readonly orgId: string
	readonly hours: number
	readonly nowMs?: number
}) => {
	const nowMs = input.nowMs ?? DateTime.nowUnsafe().epochMilliseconds
	const windowMs = Num.multiply(input.hours, 3_600_000)
	const startMs = Num.subtract(nowMs, windowMs)
	/** The time of item `index` of `count`, spread evenly over the window. */
	const at = (index: number, count: number) =>
		Num.sum(startMs, Math.floor(Num.multiply(Num.divideUnsafe(index, count), windowMs)))
	const sessionIds = Arr.makeBy(SESSIONS, () => `s_${traceIdHex()}`)
	const sessionOf = (index: number, count: number) =>
		sessionIds[Math.floor(Num.multiply(Num.divideUnsafe(index, count), SESSIONS))] ?? ""
	const identity = {
		"user.id": DEMO_USER.id,
		"user.name": DEMO_USER.name,
		"user.email": DEMO_USER.email,
		"maple.demo": "true",
	}
	const resource = resourceAttrs("demo-api", input.orgId)

	const requests = Arr.makeBy(REQUESTS, (index): { trace: TraceRow; logs: ReadonlyArray<LogRow> } => {
		const { method, route } = OPERATIONS[Num.remainder(index, OPERATIONS.length)] ?? OPERATIONS[0]
		const name = route === "" ? method : `${method} ${route}`
		const failed = every(index, 12)
		const durationMs = Num.sum(40, Num.multiply(Num.remainder(index, 7), 30))
		const requestAt = at(index, REQUESTS)
		const endAt = Num.sum(requestAt, durationMs)
		const traceId = traceIdHex()
		const spanId = spanIdHex()
		const message = `Payment provider timed out in ${name}`
		const log = (timestampMs: number, body: string, level: readonly [text: string, number: number]) =>
			makeLogRow({
				timestamp: fmtMetricTs(timestampMs),
				trace_id: traceId,
				span_id: spanId,
				severity_text: level[0],
				severity_number: level[1],
				service_name: "demo-api",
				body,
				resource_attributes: resource,
				log_attributes: identity,
			})
		return {
			trace: makeTraceRow({
				start_time: fmtMetricTs(requestAt),
				trace_id: traceId,
				span_id: spanId,
				span_name: name,
				span_kind: "Server",
				service_name: "demo-api",
				duration: Num.multiply(durationMs, 1_000_000),
				status_code: failed ? "Error" : "Ok",
				status_message: failed ? message : "",
				resource_attributes: resource,
				span_attributes: {
					...identity,
					"session.id": sessionOf(index, REQUESTS),
					"http.request.method": method,
					"http.response.status_code": failed ? "504" : "200",
					...(route !== "" && { "http.route": route }),
				},
				...(failed && {
					events_timestamp: [fmtMetricTs(endAt)],
					events_name: ["exception"],
					events_attributes: [
						{ "exception.type": "PaymentTimeoutError", "exception.message": message },
					],
				}),
			}),
			logs: [
				log(requestAt, `${name} started`, ["Info", 9]),
				failed ? log(endAt, message, ["Error", 17]) : log(endAt, `${name} finished`, ["Info", 9]),
			],
		}
	})

	const eventRows = Arr.makeBy(EVENTS, (index) => {
		const custom = every(index, 3)
		const page = PAGES[Num.remainder(index, PAGES.length)] ?? PAGES[0]
		return {
			org_id: input.orgId,
			timestamp: fmtMetricTs(at(index, EVENTS)),
			source: "browser",
			session_id: sessionOf(index, EVENTS),
			seq: Num.increment(index),
			visitor_id: VISITOR_ID,
			user_id: DEMO_USER.id,
			group_id: DEMO_GROUP_ID,
			kind: custom ? "custom" : "navigation",
			event_name: custom ? "query_run" : "$pageview",
			host: HOST,
			page_path: page,
			url: `https://${HOST}${page}`,
			service_name: "demo-frontend",
			attributes: {},
		}
	})

	const sessionRows = Arr.map(sessionIds, (sessionId, index) => {
		const events = Arr.filter(eventRows, (row) => row.session_id === sessionId)
		const sessionStart = at(index, SESSIONS)
		// Past the session's last event and request, short of the next session.
		const durationMs = Math.floor(Num.multiply(Num.divideUnsafe(windowMs, SESSIONS), 0.99))
		const end = fmtMetricTs(Num.sum(sessionStart, durationMs))
		const pageViews = Arr.filter(events, (row) => row.kind === "navigation").length
		return {
			org_id: input.orgId,
			session_id: sessionId,
			start_time: fmtMetricTs(sessionStart),
			end_time: end,
			duration_ms: durationMs,
			status: "ended",
			user_id: DEMO_USER.id,
			group_id: DEMO_GROUP_ID,
			url_initial: `https://${HOST}/dashboards`,
			user_agent: "",
			browser_name: "Chrome",
			os_name: "Mac OS",
			device_type: "desktop",
			country: "DE",
			service_name: "demo-frontend",
			page_views: pageViews,
			click_count: Num.multiply(pageViews, 3),
			error_count: 0,
			trace_ids: Arr.map(
				Arr.filter(requests, ({ trace }) => trace.span_attributes["session.id"] === sessionId),
				({ trace }) => trace.trace_id,
			),
			resource_attributes: {},
			version: 1,
			visitor_id: VISITOR_ID,
			visitor_is_new: index === 0 ? 1 : 0,
			referrer: "",
			referrer_host: "",
			utm_source: "",
			utm_medium: "",
			utm_campaign: "",
			host: HOST,
			entry_path: events[0]?.page_path ?? "/",
			exit_path: events.at(-1)?.page_path ?? "/",
			language: "en-US",
			last_activity_at: end,
		}
	})

	return {
		traceRows: Arr.map(requests, (request) => request.trace),
		logRows: Arr.flatMap(requests, (request) => request.logs),
		sessionRows,
		eventRows,
	}
}
