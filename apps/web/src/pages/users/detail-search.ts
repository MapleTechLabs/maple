import type {
	UserActivityItem,
	UserEventItem,
	UserLogItem,
	UserOperationItem,
	UserProfileItem,
	UserTraceItem,
} from "@maple/domain/http"
import { ErrorIssueId } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { TimeWindow } from "../../data/time-range"
import type { PresetValue } from "../../kit/time-controls"
import { shownTimeSearch } from "../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../route"
import type { UserDetailSearch, UserDetailTab } from "../../route/search"
import type { UserOverview } from "../../queries/users"
import { CALENDAR_DAYS } from "./calendar"
import { formatWarehouseDateTime, formatWarehouseDateTimeMs } from "@maple/query-client/datetime"
import type {
	ActivityItem,
	UserDetail,
	UserEvent,
	UserIssue,
	UserLog,
	UserMcpSession,
	UserOperation,
	UserProfile,
	UserTrace,
} from "./data"

// `/users/$userId`'s URL search, what it asks the API for, and the API's answers as the views draw
// them, with each row's link built from the app's routes.

export type Search = typeof UserDetailSearch.Type
type ActivityData = UserOverview["activity"]
type IssuesData = UserOverview["issues"]

export const DEFAULT_PRESET: PresetValue = "1w"

/** The page's URL; the Activity tab is the default, so it leaves `tab` out. */
export const userDetailHref = (userId: string, search: Search): string =>
	hrefOf(
		AppRoute.UserDetail({
			userId,
			search: { ...search, tab: search.tab === "activity" ? undefined : search.tab },
		}),
	)

/** The open tab: the URL's, else Activity. */
export const tabOf = (search: Search): UserDetailTab => search.tab ?? "activity"

/** The window on screen: what a link to another page, with its own default, carries along. */
export const windowSearch = (search: Search) => shownTimeSearch(search, DEFAULT_PRESET)

/** The namespace in effect: the org-global pin wins over one picked on this page. */
export const activeNamespace = (search: Search, pinnedNamespace: string | null): string | null =>
	pinnedNamespace ?? (search.namespace === undefined || search.namespace === "" ? null : search.namespace)

/** Every read's inputs: the user, the window and the namespace scope. */
export const detailInputs = (
	userId: string,
	search: Search,
	window: TimeWindow,
	pinnedNamespace: string | null,
) => {
	const namespace = activeNamespace(search, pinnedNamespace)
	return {
		userId,
		startTime: window.startTime,
		endTime: window.endTime,
		namespaces: namespace === null ? [] : [namespace],
	}
}

const HOUR_MS = 3_600_000
const DAY_MS = Num.multiply(24, HOUR_MS)

/**
 * The calendar's window: the last 365 UTC days, to the end of the current hour, so it holds the
 * newest activity and its request key is steady within the hour. It ignores the page's time range.
 */
export const calendarWindow = (nowMs: number) => {
	const endMs = Num.multiply(Num.increment(Math.floor(Num.divideUnsafe(nowMs, HOUR_MS))), HOUR_MS)
	const firstDay = Num.subtract(Math.floor(Num.divideUnsafe(nowMs, DAY_MS)), Num.decrement(CALENDAR_DAYS))
	const startMs = Num.multiply(firstDay, DAY_MS)
	return { startTime: formatWarehouseDateTime(startMs), endTime: formatWarehouseDateTime(endMs) }
}

/** One MCP session's page on its server, over the user page's window. */
export const mcpSessionHref = (service: string, sessionId: string, search: Search): string =>
	hrefOf(AppRoute.McpServerSession({ serviceName: service, sessionId, search: windowSearch(search) }))

/** The people list, for a user no signal carries. */
export const ALL_USERS_HREF = hrefOf(AppRoute.Users({ search: { view: "people" } }))

/** The directory filtered to one group, over the user page's window. */
export const groupUsersHref = (groupId: string, search: Search): string =>
	hrefOf(AppRoute.Users({ search: { ...windowSearch(search), view: "people", groups: [groupId] } }))

/** A session's replay; `atMs` starts it at that moment. */
export const replayHref = (sessionId: string, atMs?: number): string =>
	hrefOf(
		AppRoute.Replay({
			sessionId,
			search: atMs === undefined ? {} : { at: formatWarehouseDateTimeMs(atMs) },
		}),
	)

/** One issue's page over the user page's window, so its hits match the row that links it. */
export const issueHref = (issueId: string, search: Search): string =>
	hrefOf(AppRoute.ErrorIssue({ issueId: decodeIssueId(issueId), search: windowSearch(search) }))

export const traceHref = (traceId: string, spanId = ""): string =>
	hrefOf(AppRoute.Trace({ traceId, search: spanId === "" ? {} : { spanId } }))

type Endpoint = Pick<UserOperationItem, "service" | "spanName" | "method" | "host" | "route">

/**
 * Narrows to an HTTP endpoint by the attributes the summary read: the method, then the route itself,
 * else its path, or every part of it between the ids, which the summary drew as `:id`.
 */
const routeFilters = ({ method, host, route }: Endpoint) => {
	const contains = (key: string, value: string) => ({ key, value, matchMode: "contains" as const })
	const parts = Arr.filter(Str.split(route, ":id"), (part) => part !== "")
	const hasIds = Str.includes(":id")(route)
	return [
		{ key: "http.request.method", value: method, or: [{ key: "http.method", value: method }] },
		...(host === ""
			? []
			: [
					{
						key: "server.address",
						value: host,
						or: [
							{ key: "net.peer.name", value: host },
							// Started by the scheme or credentials and ended by its path or port, so a.example
							// leaves out a.example.org.
							...Arr.flatMap(["url.full", "http.url"], (key) => [
								contains(key, `//${host}/`),
								contains(key, `//${host}:`),
								contains(key, `@${host}/`),
								contains(key, `@${host}:`),
							]),
						],
					},
				]),
		...Arr.map(parts, (part) => ({
			key: "http.route",
			value: route,
			or: [
				{ key: "url.template", value: route },
				// A path without ids is matched whole, so /cart leaves out /cart/items.
				...(hasIds
					? [contains("url.path", part), contains("http.target", part)]
					: [
							{ key: "url.path", value: part },
							{ key: "http.target", value: part },
							contains("http.target", `${part}?`),
						]),
				...Arr.map(["url.full", "http.url"], (key) => contains(key, part)),
			],
		})),
	]
}

/**
 * /traces narrowed to one endpoint's requests from this user (`user.id`, else `enduser.id`), in the
 * span view: an operation counts entry spans, and many have a parent the root-only list would hide.
 * It carries the window the page resolved, so a preset-less page and /traces read the same hours.
 */
export const operationTracesHref = (
	userId: string,
	operation: Endpoint,
	search: Search,
	window: TimeWindow | null,
): string =>
	hrefOf(
		AppRoute.Traces({
			search: {
				...(window === null
					? windowSearch(search)
					: { startTime: window.startTime, endTime: window.endTime }),
				services: [operation.service],
				// An HTTP endpoint is matched by its attributes: its spans may each be named differently.
				...(operation.route === "" && { spanNames: [operation.spanName] }),
				...(search.namespace !== undefined &&
					search.namespace !== "" && { namespaces: [search.namespace] }),
				rootOnly: false,
				attributeFilters: [
					{ key: "user.id", value: userId, or: [{ key: "enduser.id", value: userId }] },
					...(operation.route === "" ? [] : routeFilters(operation)),
				],
			},
		}),
	)

/**
 * One user's reads under `window`: the overview always; the Traces and Logs tabs' reads only while
 * their tab is open; the calendar (the last year, whatever the range) on Activity; the group card
 * once the overview names a group, org-wide under the pin. `undefined` reads nothing.
 */
export const userReads = (
	userId: string,
	search: Search,
	resolved: Readonly<{ window: TimeWindow; nowMs: number }>,
	orgId: string,
	pinnedNamespace: string | null,
	groupId: string | null,
) => {
	const args = { orgId, ...detailInputs(userId, search, resolved.window, pinnedNamespace) }
	const tab = tabOf(search)
	return {
		overview: args,
		traces: tab === "traces" ? args : undefined,
		logs: tab === "logs" ? args : undefined,
		calendar: tab === "activity" ? { ...args, ...calendarWindow(resolved.nowMs) } : undefined,
		groupStats:
			groupId === null
				? undefined
				: {
						orgId,
						groupId,
						startTime: resolved.window.startTime,
						endTime: resolved.window.endTime,
						namespaces: pinnedNamespace === null ? [] : [pinnedNamespace],
					},
	}
}

const decodeIssueId = Schema.decodeSync(ErrorIssueId)

const EMPTY_ACTIVITY: ActivityData = { sessions: [], events: [], mcpSessions: [], activity: [] }

export const toProfile = (profile: UserProfileItem): UserProfile => ({
	userId: profile.userId,
	name: profile.name,
	email: profile.email,
	groupId: profile.groupId,
	groupName: profile.groupName,
	namespaces: Arr.dedupe(
		Arr.filter(
			Arr.map(profile.services, (service) => service.namespace),
			(namespace) => namespace !== "",
		),
	),
	firstSeenMs: profile.firstSeenMs,
	lastSeenMs: profile.lastSeenMs,
	sessions: profile.sessions,
	errors: profile.replayErrors,
	topRoute: profile.topRoute,
	signals: profile.signals,
	activity: profile.activity,
	traits: Arr.map(profile.traits, (trait) => [trait.key, trait.value] as const),
	visitorIds: profile.visitorIds,
	services: profile.services,
	devices: profile.devices,
	location: profile.country,
	recordedMs: profile.recordedMs,
	events: profile.events,
	distinctEvents: profile.distinctEvents,
	mcpCalls: profile.mcpCalls,
	requests: profile.requests,
	issues: profile.issues,
	issueHits: profile.issueHits,
	failedRate: profile.failedRate,
	p95Ms: profile.p95Ms,
	logs: profile.logs,
	traces: profile.traces,
})

/** An event of a session without a recording opens its trace instead, when it has one. */
const eventOpens = ({ sessionId, traceId, isRecorded }: UserEventItem): UserEvent["opens"] => {
	if (traceId !== "" && (sessionId === "" || !isRecorded)) return "trace"
	return sessionId === "" ? null : "replay"
}

/** The page a timeline row opens: an issue, a replay, an MCP session on its server, a trace, else none. */
export const activityHref = (item: UserActivityItem, search: Search): string | null => {
	if (item.issueId !== null) return issueHref(item.issueId, search)
	if (item.kind === "event" && item.sessionId !== null) return replayHref(item.sessionId, item.atMs)
	if (item.traceId !== null) return traceHref(item.traceId)
	if (item.sessionId === null) return null
	switch (item.kind) {
		case "session":
			return replayHref(item.sessionId)
		case "mcp":
			return mcpSessionHref(item.service, item.sessionId, search)
		default:
			return null
	}
}

/** What the Errors, Traces and Logs tabs draw; each read may still be out (no rows yet). */
export type TabReads = Readonly<{
	issues?: IssuesData | undefined
	traces?: ReadonlyArray<UserTraceItem> | undefined
	operations?: ReadonlyArray<UserOperationItem> | undefined
	operationsSinceMs?: number | undefined
	logs?: ReadonlyArray<UserLogItem> | undefined
	/** The window the page resolved, which links to other pages carry; `null` before it has one. */
	window?: TimeWindow | null
}>

export const toUserIssue = (issue: IssuesData["issues"][number], search: Search): UserIssue => ({
	issueId: issue.issueId,
	type: issue.type === "" ? "Unknown Error" : issue.type,
	message: issue.message,
	service: issue.service,
	hits: issue.hits,
	lastSeenMs: issue.lastSeenMs,
	status: issue.status,
	href: issue.issueId === null ? null : issueHref(issue.issueId, search),
})

/** An event opens the session it was sent in, at that moment, else its trace. */
const toUserEvent = (event: UserEventItem): UserEvent => {
	const opens = eventOpens(event)
	return {
		...event,
		opens,
		href:
			opens === "replay"
				? replayHref(event.sessionId, event.atMs)
				: opens === "trace"
					? traceHref(event.traceId)
					: null,
	}
}

/** The part of the window the endpoints were totalled over, so a link counts the same requests. */
const totalledWindow = (window: TimeWindow | null, sinceMs: number | undefined): TimeWindow | null =>
	window === null || sinceMs === undefined
		? window
		: { ...window, startTime: formatWarehouseDateTime(sinceMs) }

/** Everything the kit body draws; the activity read may still be out (no rows yet). */
export const toUserDetail = (
	profile: UserProfileItem,
	activity: ActivityData | undefined,
	search: Search,
	tabs: TabReads = {},
): UserDetail => {
	const data = activity ?? EMPTY_ACTIVITY
	return {
		...(activity === undefined && { activityPending: true }),
		profile: toProfile(profile),
		activity: Arr.map(data.activity, (item): ActivityItem => ({
			kind: item.kind,
			atMs: item.atMs,
			service: item.service,
			title: item.title,
			detail: item.detail,
			tone: item.tone,
			href: activityHref(item, search),
			opensReplay: item.kind === "event" && item.sessionId !== null,
		})),
		sessions: Arr.map(data.sessions, (session) => ({
			sessionId: session.sessionId,
			service: session.service,
			startedMs: session.startedMs,
			durationMs: session.durationMs,
			pages: session.pages,
			clicks: session.clicks,
			errors: session.errors,
			entry: session.entryPath === "" ? "/" : session.entryPath,
			browser: session.browser,
			os: session.os,
			country: session.country,
			isRecorded: session.isRecorded,
			status: session.status,
			lastActivityMs: session.lastActivityMs,
			href: replayHref(session.sessionId),
		})),
		issues: Arr.map(tabs.issues?.issues ?? [], (issue) => toUserIssue(issue, search)),
		traces: Arr.map(tabs.traces ?? [], (trace): UserTrace => ({
			traceId: trace.traceId,
			atMs: trace.atMs,
			rootSpan: trace.spanName,
			service: trace.service,
			durationMs: trace.durationMs,
			status: trace.status,
			isError: trace.status === "Error",
			spanKind: trace.spanKind,
			attributes: trace.attributes,
			href: traceHref(trace.traceId),
		})),
		operationsSinceMs: tabs.operationsSinceMs ?? null,
		operations: Arr.map(tabs.operations ?? [], (operation): UserOperation => ({
			service: operation.service,
			name: operation.spanName,
			method: operation.method,
			host: operation.host,
			route: operation.route,
			requests: operation.requests,
			errors: operation.errors,
			p50Ms: operation.p50Ms,
			p95Ms: operation.p95Ms,
			lastSeenMs: operation.lastSeenMs,
			href: operationTracesHref(
				profile.userId,
				operation,
				search,
				totalledWindow(tabs.window ?? null, tabs.operationsSinceMs),
			),
		})),
		logs: Arr.map(tabs.logs ?? [], (log): UserLog => ({
			atMs: log.atMs,
			severity: log.severity,
			service: log.service,
			body: log.body,
			href: log.traceId === "" ? null : traceHref(log.traceId, log.spanId),
		})),
		events: Arr.map(data.events, toUserEvent),
		mcpSessions: Arr.map(data.mcpSessions, (session): UserMcpSession => ({
			service: session.service,
			sessionId: session.sessionId,
			client: session.client,
			kind: session.kind,
			calls: session.calls,
			errors: session.errors,
			tools: session.tools,
			firstSeenMs: session.firstSeenMs,
			lastSeenMs: session.lastSeenMs,
			href: mcpSessionHref(session.service, session.sessionId, search),
		})),
	}
}
