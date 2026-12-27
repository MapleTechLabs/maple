/**
 * The fixture week (`fixture-week.ts`) as the users API answers it, so tests and the
 * lab feed the pages the same rows the warehouse would: filtered by the request's inputs.
 */
import {
	ErrorIssueId,
	type UserActivityItem,
	type UserEventItem,
	type UserIssueItem,
	type UserListItem,
	type UserMcpSessionItem,
	type UserProfileItem,
	type UserSessionItem,
	type UsersGroupItem,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Option, Order, Record, Schema, String as Str } from "effect"
import type { UserLogsPage, UserTracesPage } from "../../queries/users"
import type { UserDetail, UserProfile, UserRow } from "./data"
import { filterUsers, scopeDetail, usersFacets, usersSummary } from "./fixture-filter"
import { USER_CALENDAR, USER_ROWS, USERS_NOW, USERS_SUMMARY } from "./fixture-week"

const DAY_MS = 86_400_000

/** The directory's filters as the list read sends them. */
export type FixtureListInputs = Readonly<{
	namespaces?: ReadonlyArray<string> | undefined
	search?: string | undefined
	hasErrors?: boolean | undefined
	hasReplay?: boolean | undefined
	groups?: ReadonlyArray<string> | undefined
}>

const listItem = (row: UserRow): UserListItem => ({ ...row, topRoute: null })

const rowsFor = (inputs: FixtureListInputs, rows: ReadonlyArray<UserRow>): ReadonlyArray<UserRow> =>
	filterUsers(
		rows,
		{
			search: inputs.search ?? "",
			hasErrors: inputs.hasErrors === true,
			hasReplay: inputs.hasReplay === true,
			namespaces: inputs.namespaces ?? [],
			groups: inputs.groups ?? [],
		},
		null,
	)

/** `listUsers` over the fixture week. */
export const fixtureUsers = (
	inputs: FixtureListInputs,
	rows: ReadonlyArray<UserRow> = USER_ROWS,
): ReadonlyArray<UserListItem> => Arr.map(rowsFor(inputs, rows), listItem)

/** `listUserGroups` over the fixture week: the most users first, the ungrouped last. */
export const fixtureGroups = (
	inputs: FixtureListInputs,
	rows: ReadonlyArray<UserRow> = USER_ROWS,
): ReadonlyArray<UsersGroupItem> => {
	const byGroup = Arr.groupBy(rowsFor(inputs, rows), (row) => row.groupId ?? "")
	const groups = Arr.map(Record.toEntries(byGroup), ([groupId, members]): UsersGroupItem => ({
		groupId: groupId === "" ? null : groupId,
		groupName: Option.getOrNull(
			Option.flatMap(
				Arr.findFirst(members, (row) => row.groupName !== null),
				(row) => Option.fromNullishOr(row.groupName),
			),
		),
		users: members.length,
		activeToday: Arr.filter(members, (row) => row.lastSeenMs >= Num.subtract(USERS_NOW, DAY_MS)).length,
		withErrors: Arr.filter(members, (row) => row.errors > 0).length,
		withReplay: Arr.filter(members, (row) => row.signals.includes("replay")).length,
		sessions: Arr.reduce(members, 0, (sum, row) => Num.sum(sum, row.sessions)),
		errors: Arr.reduce(members, 0, (sum, row) => Num.sum(sum, row.errors)),
		requests: Arr.reduce(members, 0, (sum, row) => Num.sum(sum, row.requests)),
		firstSeenMs: Arr.reduce(members, USERS_NOW, (first, row) =>
			Num.ReducerMin.combine(first, row.firstSeenMs),
		),
		lastSeenMs: Arr.reduce(members, 0, (latest, row) => Num.ReducerMax.combine(latest, row.lastSeenMs)),
	}))
	const sorted = Arr.sort(
		groups,
		Order.flip(Order.mapInput(Order.Number, (group: UsersGroupItem) => group.users)),
	)
	return [
		...Arr.filter(sorted, (group) => group.groupId !== null),
		...Arr.filter(sorted, (group) => group.groupId === null),
	]
}

/** `getUsersFacets` over the fixture week, under the org pin (`namespaces` holds it, or nothing). */
export const fixtureFacets = (namespaces: ReadonlyArray<string>) => {
	const pinned = namespaces[0] ?? null
	const facets = usersFacets(USER_ROWS, pinned)
	const summary = usersSummary(USER_ROWS, pinned, USERS_SUMMARY, USERS_NOW)
	return {
		namespaces: facets.namespaces,
		groups: Arr.map(facets.groups, (group) => ({
			name: group.name,
			label: group.label,
			count: group.count,
		})),
		withErrors: facets.withErrors,
		withReplay: facets.withReplay,
		identified: summary.identified,
		activeToday: summary.activeToday,
		anonymousVisitors: summary.anonymousVisitors,
	}
}

const decodeIssueId = Schema.decodeSync(ErrorIssueId)

/** The fixture's issue ids are labels; the API's are uuids, made here from their number. */
const issueIdOf = (label: string | null): ErrorIssueId | null =>
	label === null
		? null
		: decodeIssueId(`0199a062-0000-7000-8000-${Str.padStart(12, "0")(Str.replace(/\D/g, "")(label))}`)

const lastSegment = (href: string): string => decodeURIComponent(Arr.lastNonEmpty(Str.split(href, "/")))

/** A profile back in the API's shape. */
export const profileItem = (profile: UserProfile): UserProfileItem => ({
	userId: profile.userId,
	name: profile.name,
	email: profile.email,
	groupId: profile.groupId,
	groupName: profile.groupName,
	traits: Arr.map(profile.traits, ([key, value]) => ({ key, value })),
	visitorIds: profile.visitorIds,
	firstSeenMs: profile.firstSeenMs,
	lastSeenMs: profile.lastSeenMs,
	sessions: profile.sessions,
	recordedMs: profile.recordedMs,
	replayErrors: profile.errors,
	events: profile.events,
	distinctEvents: profile.distinctEvents,
	mcpRequests: profile.mcpCalls,
	mcpCalls: profile.mcpCalls,
	devices: profile.devices,
	country: profile.location,
	services: profile.services,
	signals: profile.signals,
	requests: profile.requests,
	failedRate: profile.failedRate,
	p95Ms: profile.p95Ms,
	traces: profile.traces,
	logs: profile.logs,
	issues: profile.issues,
	issueHits: profile.issueHits,
	topRoute: profile.topRoute,
	activity: profile.activity,
})

/** One user's whole answer set (overview, traces, logs), as each read returns its part. */
export type FixtureUserAnswers = Readonly<{
	profile: UserProfileItem
	activity: Readonly<{
		sessions: ReadonlyArray<UserSessionItem>
		events: ReadonlyArray<UserEventItem>
		olderThan?: string
		mcpSessions: ReadonlyArray<UserMcpSessionItem>
		activity: ReadonlyArray<UserActivityItem>
	}>
	issues: Readonly<{ issues: ReadonlyArray<UserIssueItem>; attributed: boolean }>
	traces: UserTracesPage
	logs: UserLogsPage
}>

/** A kit-shaped user (`fixture-week`'s) as the API answers for it, narrowed to `namespace`. */
export const fixtureUser = (detail: UserDetail, namespace: string | null = null): FixtureUserAnswers => {
	const scoped = scopeDetail(detail, namespace)
	return {
		profile: profileItem(scoped.profile),
		activity: {
			sessions: Arr.map(scoped.sessions, (session) => ({
				sessionId: session.sessionId,
				service: session.service,
				startedMs: session.startedMs,
				durationMs: session.durationMs,
				pages: session.pages,
				errors: session.errors,
				entryPath: session.entry,
				device: `${session.browser} · ${session.os}`,
				browser: session.browser,
				os: session.os,
				country: session.country,
				clicks: session.clicks,
				isRecorded: session.isRecorded,
				status: session.status,
				lastActivityMs: session.lastActivityMs,
			})),
			events: Arr.map(scoped.events, (event) => ({
				atMs: event.atMs,
				name: event.name,
				source: event.source,
				service: event.service,
				detail: event.pagePath,
				pagePath: event.pagePath,
				host: event.host,
				properties: event.properties,
				sessionId: event.sessionId,
				isRecorded: event.opens !== "trace",
				traceId: event.opens === "trace" && event.href !== null ? lastSegment(event.href) : "",
			})),
			mcpSessions: Arr.map(scoped.mcpSessions, (session) => ({
				service: session.service,
				sessionId: session.sessionId,
				source: "issued" as const,
				client: session.client,
				kind: session.kind,
				requests: session.calls,
				calls: session.calls,
				errors: session.errors,
				tools: session.tools,
				firstSeenMs: session.firstSeenMs,
				lastSeenMs: session.lastSeenMs,
			})),
			activity: Arr.map(scoped.activity, (item) => {
				const href = item.href
				const opens = href !== null && (item.kind === "session" || item.kind === "mcp")
				return {
					kind: item.kind,
					atMs: item.atMs,
					service: item.service,
					title: item.title,
					detail: item.detail,
					tone: item.tone,
					sessionId: opens ? lastSegment(href) : null,
					traceId: href !== null && Str.startsWith("/traces/")(href) ? lastSegment(href) : null,
					issueId: null,
				}
			}),
		},
		issues: {
			issues: Arr.map(scoped.issues, (issue) => ({
				issueId: issueIdOf(issue.issueId),
				fingerprintHash: `fp_${issue.type}`,
				type: issue.type,
				message: issue.message,
				service: issue.service,
				hits: issue.hits,
				firstSeenMs: issue.lastSeenMs,
				lastSeenMs: issue.lastSeenMs,
				status: issue.status,
			})),
			attributed: scoped.profile.issues !== null,
		},
		traces: {
			traces: Arr.map(scoped.traces, (trace) => ({
				traceId: trace.traceId,
				spanId: `${trace.traceId}01`,
				atMs: trace.atMs,
				spanName: trace.rootSpan,
				service: trace.service,
				durationMs: trace.durationMs,
				status: trace.status,
				isRoot: true,
				spanKind: trace.spanKind,
				attributes: trace.attributes,
			})),
			operations: Arr.map(scoped.operations, (operation) => ({
				service: operation.service,
				spanName: operation.name,
				method: operation.method,
				host: operation.host,
				route: operation.route,
				requests: operation.requests,
				errors: operation.errors,
				p50Ms: operation.p50Ms,
				p95Ms: operation.p95Ms,
				lastSeenMs: operation.lastSeenMs,
			})),
			hasMore: false,
		},
		logs: {
			logs: Arr.map(scoped.logs, (log) => ({
				atMs: log.atMs,
				severity: log.severity,
				service: log.service,
				body: log.body,
				traceId: log.href === null ? "" : lastSegment(log.href),
				spanId: "",
			})),
			hasMore: false,
		},
	}
}

/** Maya's last year, as the calendar read answers. */
export const MAYA_CALENDAR = { days: USER_CALENDAR, indexed: true }
