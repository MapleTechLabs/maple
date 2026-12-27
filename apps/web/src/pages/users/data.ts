import {
	USER_MCP_SESSIONS_LIMIT,
	type UserCalendarDay,
	type UserChannel,
	type WorkflowState,
} from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { McpClientKind } from "@maple/domain/mcp-clients"
import { SESSION_LIVE_WINDOW_SECONDS } from "@maple/domain/query-engine"
import { getHttpInfo } from "@maple/ui/lib/http"
import { Number as Num, Array as Arr, Order, Record as Rec, String as Str } from "effect"
import { USER_DETAIL_TABS, type UserDetailTab } from "../../route/search"

// What the users pages draw: one row per end user the SDKs identified, and one user's profile.
// The ids come from `identify()` (session_replays, product_events) and `user.id` / `enduser.id`
// on spans and logs. Every row that comes from a service carries it, so the page can scope to a
// namespace (`service.namespace`): spans and logs carry theirs, replays and events resolve it
// through the service.

/** A signal Maple holds for a user, shown as a tag in the directory. */
export type UserSignal = "replay" | "traces" | "logs" | "events" | "mcp"

export type UserRow = Readonly<{
	userId: string
	name: string | null
	email: string | null
	groupId: string | null
	/** The group's `identify({ groupName })`, `null` when none was sent. */
	groupName: string | null
	/** The `service.namespace`s this user's signals came from, most active first. */
	namespaces: ReadonlyArray<string>
	firstSeenMs: number
	lastSeenMs: number
	sessions: number
	errors: number
	requests: number
	/** Classified requests per channel, most first; empty when none was classified. */
	channels: ReadonlyArray<UserChannel>
	signals: ReadonlyArray<UserSignal>
	/** Requests per day over the window, oldest first. */
	activity: ReadonlyArray<number>
}>

const CHANNEL_LABEL = {
	web: "Web",
	mobile: "Mobile",
	api: "API",
	mcp: "MCP",
} as const satisfies Record<UserChannel["channel"], string>

/** A share in whole percents, `<1%` for a sliver. */
const wholePercent = (fraction: number): string =>
	fraction > 0 && fraction < 0.01 ? "<1%" : `${Num.round(Num.multiply(fraction, 100), 0)}%`

/**
 * The channel a user's requests mostly came from, its share (`null` when it is the only one) and
 * the whole split for a tooltip; `null` without classified requests.
 */
export const channelSummary = (
	channels: ReadonlyArray<UserChannel>,
): Readonly<{ label: string; share: string | null; split: string }> | null => {
	const total = Arr.reduce(channels, 0, (sum, entry) => Num.sum(sum, entry.requests))
	const [top] = channels
	if (top === undefined || total === 0) return null
	const part = (entry: UserChannel) =>
		`${CHANNEL_LABEL[entry.channel]} ${wholePercent(Num.divideUnsafe(entry.requests, total))}`
	return {
		label: CHANNEL_LABEL[top.channel],
		share: channels.length === 1 ? null : wholePercent(Num.divideUnsafe(top.requests, total)),
		split: Arr.join(Arr.map(channels, part), " · "),
	}
}

/** A service the user's signals came from; `signals` counts their sessions, events and MCP requests. */
export type UserService = Readonly<{ service: string; namespace: string; signals: number }>
export type UserDevice = Readonly<{ browser: string; os: string; sessions: number }>

/**
 * One user's profile. The request figures (`requests`, `failedRate`, `p95Ms`, `traces`, `logs`) are
 * `null` where the org's warehouse has no per-user rollup, the issue figures where its errors carry
 * no user id. `errors` is the replay errors; `issueHits` the error occurrences that named the user.
 */
export type UserProfile = Omit<UserRow, "requests" | "channels"> &
	Readonly<{
		/** The user's busiest route, `null` without requests. */
		topRoute: string | null
		traits: ReadonlyArray<readonly [string, string]>
		visitorIds: ReadonlyArray<string>
		services: ReadonlyArray<UserService>
		devices: ReadonlyArray<UserDevice>
		location: string | null
		recordedMs: number
		events: number
		distinctEvents: number
		mcpCalls: number
		requests: number | null
		issues: number | null
		issueHits: number | null
		failedRate: number | null
		p95Ms: number | null
		logs: number | null
		traces: number | null
	}>

export type ActivityKind = "error" | "request" | "event" | "session" | "log" | "mcp"

export type ActivityItem = Readonly<{
	kind: ActivityKind
	atMs: number
	service: string
	title: string
	detail: string
	tone: "crit" | "warn" | "neutral"
	/** The page the row opens (a replay, an MCP session, a trace); `null` when it has none. */
	href: string | null
	/** `href` is a replay, whatever the row's kind. */
	opensReplay?: boolean
}>

export type UserSession = Readonly<{
	sessionId: string
	/** The browser SDK's `serviceName`. */
	service: string
	startedMs: number
	durationMs: number
	pages: number
	clicks: number
	errors: number
	entry: string
	browser: string
	os: string
	/** ISO code, `''` when unknown. */
	country: string
	/** A replay was recorded, not only the session's events. */
	isRecorded: boolean
	/** The recorder's `active` or `ended`. */
	status: string
	lastActivityMs: number
	href: string
}>

/** Open now: not ended, and heard from within the live window (a killed tab never says it ended). */
export const isLiveSession = (session: UserSession, nowMs: number): boolean =>
	session.status === "active" &&
	Num.subtract(nowMs, session.lastActivityMs) <= Num.multiply(SESSION_LIVE_WINDOW_SECONDS, 1000)

/** The page read as many MCP sessions as it lists, so older ones may be missing. */
export const isMcpListCut = (detail: Pick<UserDetail, "mcpSessions">): boolean =>
	detail.mcpSessions.length >= USER_MCP_SESSIONS_LIMIT

/** One issue the user hit; `issueId`, `status` and `href` are `null` until its fingerprint is promoted. */
export type UserIssue = Readonly<{
	issueId: string | null
	type: string
	message: string
	service: string
	/** Occurrences that named this user. */
	hits: number
	lastSeenMs: number
	status: WorkflowState | null
	href: string | null
}>

/** One request of the user: its entry span, and the trace page it opens. */
export type UserTrace = Readonly<{
	traceId: string
	atMs: number
	/** The entry span's name, e.g. `POST /api/checkout`. */
	rootSpan: string
	service: string
	durationMs: number
	/** `Ok`, `Error` or `Unset`. */
	status: string
	isError: boolean
	/** The OTel span kind: `Client` for a request the browser or an app sent. */
	spanKind: string
	/** The HTTP attributes that name the request and carry its status code. */
	attributes: Readonly<Record<string, string>>
	href: string
}>

/** Back-to-back requests to the same endpoint with the same outcome, newest first. */
export type UserTraceRun = Readonly<{
	newest: UserTrace
	/** The run's slowest request: the one worth opening. */
	slowest: UserTrace
	count: number
}>

/** The host an outgoing request called, else its span name; `''` for one the service served. */
const calledHost = ({ spanKind, attributes, rootSpan }: UserTrace): string =>
	spanKind === "Client"
		? (URL.parse(attributes["url.full"] ?? attributes["http.url"] ?? "")?.host ??
			attributes["server.address"] ??
			attributes["net.peer.name"] ??
			rootSpan)
		: ""

/** The attributes a request is titled by: a target's query can hold a token, and only splits repeats. */
export const titleAttributes = (attributes: UserTrace["attributes"]): UserTrace["attributes"] =>
	Rec.map(attributes, (value, key) => (key === "http.target" ? Str.replace(/[?#].*$/, "")(value) : value))

const requestName = (trace: UserTrace): string => {
	const info = getHttpInfo({
		spanName: trace.rootSpan,
		spanAttributes: { ...titleAttributes(trace.attributes) },
		spanKind: trace.spanKind,
	})
	return info === null
		? trace.rootSpan
		: `${info.method} ${info.route ?? trace.rootSpan} ${info.statusCode ?? ""} ${calledHost(trace)}`
}

/** Folds consecutive repeats (same service, request, host and outcome), so a polling loop reads as one row. */
export const foldTraces = (traces: ReadonlyArray<UserTrace>): ReadonlyArray<UserTraceRun> => {
	const named = Arr.map(traces, (trace) => ({ trace, name: requestName(trace) }))
	if (!Arr.isReadonlyArrayNonEmpty(named)) return []
	const runs = Arr.groupWith(
		named,
		(a, b) =>
			a.name === b.name && a.trace.service === b.trace.service && a.trace.isError === b.trace.isError,
	)
	return Arr.map(runs, (run) => ({
		newest: run[0].trace,
		slowest: Arr.reduce(run, run[0].trace, (slowest, { trace }) =>
			trace.durationMs > slowest.durationMs ? trace : slowest,
		),
		count: run.length,
	}))
}

/** Folds consecutive events that say the same thing: name, service, page and properties; each trace stays reachable. */
export const foldEvents = (
	events: ReadonlyArray<UserEvent>,
): ReadonlyArray<Readonly<{ newest: UserEvent; count: number }>> => {
	if (!Arr.isReadonlyArrayNonEmpty(events)) return []
	const runs = Arr.groupWith(
		events,
		(a, b) =>
			a.name === b.name &&
			a.service === b.service &&
			a.source === b.source &&
			a.sessionId === b.sessionId &&
			a.pagePath === b.pagePath &&
			a.host === b.host &&
			a.opens === b.opens &&
			(a.opens !== "trace" || a.href === b.href) &&
			a.properties.length === b.properties.length &&
			Arr.every(a.properties, ({ key, value }, index) => {
				const other = b.properties[index]
				return other?.key === key && other.value === value
			}),
	)
	return Arr.map(runs, (run) => ({ newest: run[0], count: run.length }))
}

/** One operation the user called, summed over the window; `href` opens its requests in /traces. */
export type UserOperation = Readonly<{
	service: string
	/** The display span name, e.g. `POST /api/checkout`. */
	name: string
	/** `''` for a span that is not HTTP. */
	method: string
	/** The host an outgoing request called, else `''`. */
	host: string
	/** `/api/orders/:id`, `''` when the span names none. */
	route: string
	requests: number
	errors: number
	p50Ms: number
	p95Ms: number
	lastSeenMs: number
	href: string
}>

/** One log line; `href` opens its trace, `null` outside one. */
export type UserLog = Readonly<{
	atMs: number
	severity: string
	service: string
	body: string
	href: string | null
}>

export type UserEvent = Readonly<{
	atMs: number
	name: string
	service: string
	/** `browser`, `server`, `mobile` or `trace`. */
	source: string
	/** `''` for an event sent without a page. */
	pagePath: string
	host: string
	properties: ReadonlyArray<Readonly<{ key: string; value: string }>>
	sessionId: string
	/** What `href` opens: the replay at this moment, else the event's trace, else nothing. */
	opens: "replay" | "trace" | null
	href: string | null
}>

/** One MCP session of the user on one MCP server, with the link to its session page. */
export type UserMcpSession = Readonly<{
	service: string
	sessionId: string
	client: string
	kind: McpClientKind
	calls: number
	errors: number
	tools: number
	firstSeenMs: number
	lastSeenMs: number
	href: string
}>

/** One UTC day the user was active, for the activity calendar. */
export type UserActivityDay = UserCalendarDay

/** The activity calendar's read: its days (only those with activity), or where it stands. */
export type UserCalendar =
	| Readonly<{ days: ReadonlyArray<UserActivityDay>; indexed: boolean }>
	| "loading"
	| Readonly<{ failure: LoadFailure }>

/** Everything the detail page reads for one user. */
export type UserDetail = Readonly<{
	profile: UserProfile
	activity: ReadonlyArray<ActivityItem>
	sessions: ReadonlyArray<UserSession>
	issues: ReadonlyArray<UserIssue>
	traces: ReadonlyArray<UserTrace>
	/** The Traces tab's summary, busiest first. */
	operations: ReadonlyArray<UserOperation>
	/** Where the endpoint summary starts when the user sends too much to total the window; else `null`. */
	operationsSinceMs: number | null
	logs: ReadonlyArray<UserLog>
	events: ReadonlyArray<UserEvent>
	mcpSessions: ReadonlyArray<UserMcpSession>
	/** The activity read (sessions, events, MCP sessions) is still out or failed: its lists are empty, not zero. */
	activityPending?: boolean
}>

export const USER_TABS = USER_DETAIL_TABS
export type UserTab = UserDetailTab

/** One user's namespaces with how much of their activity each holds, for the rail and the scope. */
export const namespacesOf = (
	profile: Pick<UserProfile, "services">,
): ReadonlyArray<Readonly<{ name: string; signals: number }>> => {
	const named = Arr.filter(profile.services, (service) => service.namespace !== "")
	const totals = Arr.reduce(named, new Map<string, number>(), (sum, service) =>
		sum.set(service.namespace, Num.sum(sum.get(service.namespace) ?? 0, service.signals)),
	)
	return Arr.sort(
		Arr.map([...totals], ([name, signals]) => ({ name, signals })),
		Order.flip(Order.mapInput(Order.Number, (namespace: { signals: number }) => namespace.signals)),
	)
}

/** A per-user average: one decimal under ten, whole numbers past it. */
export const perUserText = (value: number): string =>
	value >= 10 ? Num.round(value, 0).toLocaleString("en-US") : value.toFixed(1)

/** A group's display name: its name, else its id; `null` without a group. */
export const groupLabel = (group: Pick<UserRow, "groupId" | "groupName">): string | null =>
	group.groupId === null ? null : (group.groupName ?? group.groupId)

/** The user's display name: their name, else their email, else the raw id. */
export const userLabel = (user: Pick<UserRow, "name" | "email" | "userId">): string =>
	user.name ?? user.email ?? user.userId
