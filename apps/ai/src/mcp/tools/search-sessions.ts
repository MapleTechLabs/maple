import { Number as Num, DateTime, Effect, Schema, Array as Arr } from "effect"
import { SearchSessionsOutput } from "@maple/domain/mcp-outputs"
import { searchSessions } from "@maple/query-engine/observability"
import { SESSION_TAGS, sessionTagsOf } from "@maple/domain/query-engine"
import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { truncate } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_SEARCH_MAX_HOURS })

type Filters = typeof SearchSessionsOutput.Type.filters

/** The filters as the parameters that set them, so a next page repeats the call. */
const filterArgs = (filters: Filters) => ({
	user_id: filters.userId,
	user_search: filters.userSearch,
	group_name: filters.groupName,
	service: filters.service,
	browser: filters.browser,
	country: filters.country,
	device_type: filters.deviceType,
	has_errors: filters.hasErrors,
	tags: filters.tags,
	duration_min_ms: filters.durationMinMs,
	duration_max_ms: filters.durationMaxMs,
	active_min_ms: filters.activeMinMs,
	active_max_ms: filters.activeMaxMs,
	event_type: filters.eventType,
	level: filters.level,
	http_status_min: filters.httpStatusMin,
	url_contains: filters.urlContains,
	message_contains: filters.messageContains,
	trace_id: filters.traceId,
})

export function registerSearchSessionsTool(server: McpToolRegistrar) {
	server.define({
		name: "search_sessions",
		title: "Search Sessions",
		description:
			"Find browser session replays (end-user web sessions). Not AI agent sessions: those are `list_agent_sessions`. Filter by who (user_id, user_search, group_name), by client, by whether the session errored, by session type (tags: `engaged` drops bots, bounces, idle tabs and glances), by how long it lasted, or by what happened inside it (an event type, console level, HTTP status, URL, message or trace id). All filters are ANDed. Then `get_session_transcript` reads a session's events and `get_session_traces` lists the backend traces it produced.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			user_id: P.optionalText("Exact match on the session's end-user id (e.g. 4632)"),
			user_search: P.optionalText(
				"Case-insensitive substring match on the identified user's name or email (e.g. ada, @acme.com)",
			),
			group_name: P.optionalText(
				"Exact match on the identified group (company / team) name (e.g. Acme Inc)",
			),
			service: P.service(),
			browser: P.optionalText("Exact match on browser name (e.g. Chrome)"),
			country: P.optionalText("Only sessions from this country (two-letter ISO code, e.g. DE)"),
			device_type: P.optionalText("Exact match on device type (e.g. desktop, mobile)"),
			has_errors: P.optionalFlag("Only sessions with at least one recorded error event"),
			tags: P.optionalOneOfList(
				SESSION_TAGS,
				"Only sessions carrying every one of these tags, so pass at most one quality tier. Quality tiers (exactly one per session): bot, bounce (<5s, no clicks), idle (one page, no clicks), glance (one page, <=2 clicks, <30s), engaged (everything else). Traits: signed_in, new_visitor.",
			),
			duration_min_ms: P.optionalNumber("Only sessions at least this long (ms)"),
			duration_max_ms: P.optionalNumber("Only sessions at most this long (ms)"),
			active_min_ms: P.optionalNumber(
				"Only sessions with at least this much active (non-idle) time (ms)",
			),
			active_max_ms: P.optionalNumber("Only sessions with at most this much active time (ms)"),
			event_type: P.optionalOneOf(
				["navigation", "click", "input", "console", "network", "error"],
				"Match sessions that contain this event type",
			),
			level: P.optionalText("Console/error level to match (e.g. error, warn)"),
			http_status_min: P.optionalNumber(
				"Match sessions with a network request status >= this (e.g. 500)",
			),
			url_contains: P.optionalText("Substring match on an in-session event/page URL"),
			message_contains: P.optionalText("Substring match on an in-session console/error message"),
			trace_id: P.optionalText("Only sessions that observed this trace id"),
			offset: P.offset({ max: 10_000 }),
			limit: P.limit({ default: 25, max: 200, noun: "sessions" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Searching sessions"],
		handler: Effect.fn("McpTool.searchSessions")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "search_sessions")
			const lim = params.limit
			const off = params.offset

			// Whether any in-session event predicate is active: drives the Matches column. Uses
			// `!== undefined` to match the query layer's `needsEventFilter`, so `http_status_min=0`
			// applies the INNER JOIN in SQL and the column alike.
			// The replay row's ErrorCount is 0 for most SDKs, so `has_errors` alone reads recorded
			// error events instead; with another event_type it keeps the row-count filter.
			const errorsViaEvents = params.has_errors === true && params.event_type === undefined
			const eventType = errorsViaEvents ? "error" : params.event_type
			const errorTypeOnly =
				eventType === "error" &&
				params.level === undefined &&
				params.http_status_min === undefined &&
				params.url_contains === undefined &&
				params.message_contains === undefined &&
				params.trace_id === undefined
			const eventFiltered =
				eventType !== undefined ||
				params.level !== undefined ||
				params.http_status_min !== undefined ||
				params.url_contains !== undefined ||
				params.message_contains !== undefined ||
				params.trace_id !== undefined

			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.user_id": params.user_id ?? "any",
				"maple.ai.event_type": params.event_type ?? "any",
				"maple.ai.limit": lim,
				"maple.ai.offset": off,
			})

			const sessions = yield* withTenantExecutor(
				searchSessions({
					startTime: st,
					endTime: et,
					...(params.user_id === undefined ? undefined : { userId: params.user_id }),
					...(params.user_search === undefined ? undefined : { userSearch: params.user_search }),
					...(params.group_name === undefined ? undefined : { groupName: params.group_name }),
					...(params.service === undefined ? undefined : { serviceName: params.service }),
					...(params.browser === undefined ? undefined : { browser: params.browser }),
					...(params.country === undefined ? undefined : { country: params.country }),
					...(params.device_type === undefined ? undefined : { deviceType: params.device_type }),
					...(errorsViaEvents || params.has_errors === undefined
						? undefined
						: { hasErrors: params.has_errors }),
					...(params.tags === undefined ? undefined : { tags: params.tags }),
					...(params.duration_min_ms === undefined
						? undefined
						: { durationMinMs: params.duration_min_ms }),
					...(params.duration_max_ms === undefined
						? undefined
						: { durationMaxMs: params.duration_max_ms }),
					...(params.active_min_ms === undefined
						? undefined
						: { activeTimeMinMs: params.active_min_ms }),
					...(params.active_max_ms === undefined
						? undefined
						: { activeTimeMaxMs: params.active_max_ms }),
					...(eventType === undefined ? undefined : { eventType }),
					...(params.level === undefined ? undefined : { eventLevel: params.level }),
					...(params.http_status_min === undefined
						? undefined
						: { eventMinStatus: params.http_status_min }),
					...(params.url_contains === undefined
						? undefined
						: { eventUrlSearch: params.url_contains }),
					...(params.message_contains === undefined
						? undefined
						: { eventMessageSearch: params.message_contains }),
					...(params.trace_id === undefined ? undefined : { eventTraceId: params.trace_id }),
					limit: lim,
					offset: off,
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers("search_sessions")))

			yield* Effect.annotateCurrentSpan("result.rowCount", sessions.length)

			const hasMore = sessions.length === lim
			return {
				timeRange: { start: st, end: et },
				// ClickHouse serializes 64-bit integer aggregates as JSON strings while Tinybird returns
				// numbers; coerce every numeric at the edge.
				sessions: Arr.map(sessions, (s) => ({
					sessionId: s.sessionId,
					userId: s.userId,
					userName: s.userName,
					userEmail: s.userEmail,
					groupId: s.groupId,
					groupName: s.groupName,
					startTime: DateTime.formatIso(s.startTime),
					durationMs: s.durationMs != null ? s.durationMs : null,
					status: s.status,
					browserName: s.browserName,
					osName: s.osName,
					deviceType: s.deviceType,
					country: s.country,
					serviceName: s.serviceName,
					pageViews: s.pageViews,
					clickCount: s.clickCount,
					// A pure error-event match counts the session's error events; trust it over a 0 column.
					errorCount: errorTypeOnly
						? Num.ReducerMax.combine(s.errorCount, s.matchCount ?? 0)
						: s.errorCount,
					traceCount: s.traceCount,
					urlInitial: truncate(s.urlInitial, 256),
					tags: sessionTagsOf(s),
					...(eventFiltered ? { matchCount: s.matchCount ?? 0 } : undefined),
				})),
				pagination: {
					offset: off,
					limit: lim,
					hasMore,
					...(hasMore ? { nextOffset: Num.sum(off, lim) } : undefined),
				},
				filters: {
					...(params.user_id === undefined ? undefined : { userId: params.user_id }),
					...(params.user_search === undefined ? undefined : { userSearch: params.user_search }),
					...(params.group_name === undefined ? undefined : { groupName: params.group_name }),
					...(params.service === undefined ? undefined : { service: params.service }),
					...(params.browser === undefined ? undefined : { browser: params.browser }),
					...(params.country === undefined ? undefined : { country: params.country }),
					...(params.device_type === undefined ? undefined : { deviceType: params.device_type }),
					...(params.has_errors === undefined ? undefined : { hasErrors: params.has_errors }),
					...(params.tags === undefined || params.tags.length === 0
						? undefined
						: { tags: params.tags }),
					...(params.duration_min_ms === undefined
						? undefined
						: { durationMinMs: params.duration_min_ms }),
					...(params.duration_max_ms === undefined
						? undefined
						: { durationMaxMs: params.duration_max_ms }),
					...(params.active_min_ms === undefined
						? undefined
						: { activeMinMs: params.active_min_ms }),
					...(params.active_max_ms === undefined
						? undefined
						: { activeMaxMs: params.active_max_ms }),
					...(params.event_type === undefined ? undefined : { eventType: params.event_type }),
					...(params.level === undefined ? undefined : { level: params.level }),
					...(params.http_status_min === undefined
						? undefined
						: { httpStatusMin: params.http_status_min }),
					...(params.url_contains === undefined ? undefined : { urlContains: params.url_contains }),
					...(params.message_contains === undefined
						? undefined
						: { messageContains: params.message_contains }),
					...(params.trace_id === undefined ? undefined : { traceId: params.trace_id }),
				},
				eventFiltered,
			}
		}),
		render: (output) => {
			const { sessions, pagination, eventFiltered } = output
			const headers = [
				"Session",
				"User",
				"Started",
				"Duration",
				"Browser",
				"Device",
				"Country",
				"Errors",
				"Tags",
				"Entry URL",
			]
			const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
			return {
				title: "Browser sessions",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Rows", pagination.offset > 0 ? `from ${Num.increment(pagination.offset)}` : undefined],
				],
				...(sessions.length === 0
					? {
							empty: {
								message: "No browser sessions matched the filters.",
								hints: ["Widen start_time/end_time, or drop some filters (they are ANDed)."],
							},
						}
					: undefined),
				blocks:
					sessions.length === 0
						? []
						: [
								doc.table(
									eventFiltered ? [...headers, "Matches"] : headers,
									Arr.map(sessions, (s) => {
										const device = Arr.join(
											Arr.filter([s.osName, s.deviceType], Boolean),
											" / ",
										)
										const row = [
											// The id every follow-up call takes; the Next list only names the first rows.
											s.sessionId,
											// Same fallback chain as the web list: a name beats an opaque id.
											s.userName || s.userEmail || s.userId || "Anonymous",
											s.startTime,
											s.durationMs !== null ? `${Num.round(s.durationMs, 0)}ms` : "—",
											s.browserName || "—",
											device || "—",
											s.country || "—",
											s.errorCount > 0 ? String(s.errorCount) : "",
											Arr.join(s.tags, " "),
											truncate(s.urlInitial, 60),
										]
										return eventFiltered ? [...row, String(s.matchCount ?? 0)] : row
									}),
								),
							],
				...(pagination.nextOffset === undefined
					? undefined
					: {
							truncation: {
								shown: sessions.length,
								noun: "sessions",
								next: doc.next(
									"search_sessions",
									{
										...window,
										...filterArgs(output.filters),
										limit: pagination.limit,
										offset: pagination.nextOffset,
									},
									"next page",
								),
							},
						}),
				next: Arr.map(sessions.slice(0, 3), (s) =>
					doc.next(
						"get_session_transcript",
						{ session_id: s.sessionId },
						`read ${s.userId ? `${s.userId}'s` : "the"} session`,
					),
				),
			}
		},
	})
}
