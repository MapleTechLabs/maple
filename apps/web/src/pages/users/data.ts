import type { UserCalendarDay, UserChannel, WorkflowState } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { McpClientKind } from "@maple/domain/mcp-clients"
import { Number as Num, Array as Arr, Order } from "effect"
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
}>

export type UserSession = Readonly<{
	sessionId: string
	/** The browser SDK's `serviceName`. */
	service: string
	startedMs: number
	durationMs: number
	pages: number
	errors: number
	entry: string
	/** The last page, when the session recorded one. */
	exit: string | null
	device: string
}>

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
	href: string
}>

/** Back-to-back requests to the same operation with the same outcome, newest first. */
export type UserTraceRun = Readonly<{
	newest: UserTrace
	/** The run's slowest request: the one worth opening. */
	slowest: UserTrace
	count: number
}>

/** Folds consecutive repeats (same service, entry span and outcome), so a polling loop reads as one row. */
export const foldRepeats = (traces: ReadonlyArray<UserTrace>): ReadonlyArray<UserTraceRun> => {
	const none: ReadonlyArray<UserTraceRun> = []
	return Arr.reduce(traces, none, (runs, trace) => {
		const last = runs[Num.decrement(runs.length)]
		const repeats =
			last !== undefined &&
			last.newest.service === trace.service &&
			last.newest.rootSpan === trace.rootSpan &&
			last.newest.isError === trace.isError
		if (!repeats) return [...runs, { newest: trace, slowest: trace, count: 1 }]
		return [
			...runs.slice(0, -1),
			{
				newest: last.newest,
				slowest: trace.durationMs > last.slowest.durationMs ? trace : last.slowest,
				count: Num.increment(last.count),
			},
		]
	})
}

/** One operation the user called, summed over the window; `href` opens its requests in /traces. */
export type UserOperation = Readonly<{
	service: string
	/** The display span name, e.g. `POST /api/checkout`. */
	name: string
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
	detail: string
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
