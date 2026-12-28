import {
	USER_MCP_SESSIONS_LIMIT,
	UserActivityResponse,
	UserCalendarResponse,
	UserEventsResponse,
	UserIssuesResponse,
	UserLogsResponse,
	UserOverviewResponse,
	UserProfileResponse,
	UserSessionsResponse,
	UserTracesResponse,
	UsersFacetsResponse,
	UsersGroupsResponse,
	UsersListResponse,
	type UserActivityItem,
	type UserCalendarDay,
	type UserChannel,
	type UserActivityRequest,
	type UserDetailRequest,
	type UserEventItem,
	type UserIssueItem,
	type UserListItem,
	type UserLogItem,
	type UserMcpSessionItem,
	type UserOperationItem,
	type UserProfileItem,
	type UserRowsRequest,
	type UserService,
	type UserSessionItem,
	type UserSignalKind,
	type UserTraceItem,
	type UsersFacetsRequest,
	type UsersGroupItem,
	type UsersGroupsRequest,
	type UsersListRequest,
	type TenantContext,
} from "@maple/domain/http"
import {
	Number as Num,
	Array as Arr,
	Clock,
	DateTime,
	Effect,
	Option,
	Order,
	Record as Rec,
	String as Str,
} from "effect"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	isMissingUserActivityChannels,
	isMissingUserActivityDaily,
	isMissingUserActivityHourly,
	isMissingUserActivityIdentity,
	isMissingPersonProperties,
} from "@maple/backend-core/warehouse/missing-table"
import { readUserMcpSessions } from "@maple/backend-observability/mcp/mcp-reads"
import { readUserIssueItems, readUserIssueTotalsRow, userIssueTotals } from "./user-issues"

// The users directory's reads (`/users`): the namespace scope is resolved to services first, since
// replays and product events carry only a service name, then the users queries run in parallel.
// Spans and logs come from `user_activity_hourly`; a BYO cluster without it (migration 0056) reads
// the other sources, and the per-user request numbers come back null or empty.

const USERS_READ_CONCURRENCY = 4
const DEFAULT_LIMIT = 200
const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
const HOUR_MS = Num.multiply(Num.multiply(60, 60), 1000)
/** Slices of the window the directory's activity bars and the profile's spark draw. */
export const ACTIVITY_BUCKETS = 7

type Window = Readonly<{ startTime: string; endTime: string; namespaces?: ReadonlyArray<string> }>
type ServiceNamespaceRow = Readonly<{ service: string; namespace: string }>

const nullIfEmpty = (value: string): string | null => (value === "" ? null : value)

/** Epoch ms of a warehouse DateTime, `0` for the empty aggregate over no rows. */
const toMs = (value: DateTime.Utc): number => Num.ReducerMax.combine(0, DateTime.toEpochMillis(value))

/**
 * The scope the users queries read: each service labelled with its busiest namespace (rows arrive
 * busiest first), and the services that emitted under any scoped namespace.
 */
export const resolveUsersScope = (
	namespaces: ReadonlyArray<string>,
	serviceRows: ReadonlyArray<ServiceNamespaceRow>,
	mcpServices: ReadonlyArray<string>,
): CH.UsersScope => {
	const primary = Arr.dedupeWith(serviceRows, (a, b) => a.service === b.service)
	const inScope = Arr.filter(serviceRows, (row) => namespaces.includes(row.namespace))
	return {
		namespaces,
		services: Arr.dedupe(Arr.map(inScope, (row) => row.service)),
		serviceNamespaces: Arr.map(primary, (row) => [row.service, row.namespace] as const),
		mcpServices,
	}
}

/** Which signals a merged user row holds; spans beyond the MCP ones are traces. */
export const signalsOf = (
	row: Readonly<{ sessions: number; events: number; mcpSpans: number; spans?: number; logLines?: number }>,
): ReadonlyArray<UserSignalKind> => [
	...(row.sessions > 0 ? ["replay" as const] : []),
	...(row.events > 0 ? ["events" as const] : []),
	...(row.mcpSpans > 0 ? ["mcp" as const] : []),
	...((row.spans ?? 0) > row.mcpSpans ? ["traces" as const] : []),
	...((row.logLines ?? 0) > 0 ? ["logs" as const] : []),
]

/**
 * A user's classified requests per channel, most first, empty channels left out. MCP, web and
 * mobile are counted; API is the classified rest.
 */
export const channelsOf = (
	row: Readonly<{
		classifiedRequests: number
		mcpRequests: number
		webRequests: number
		mobileRequests: number
	}>,
): ReadonlyArray<UserChannel> => {
	const api = Num.subtract(
		Num.subtract(Num.subtract(row.classifiedRequests, row.mcpRequests), row.webRequests),
		row.mobileRequests,
	)
	const counted: ReadonlyArray<UserChannel> = [
		{ channel: "mcp", requests: row.mcpRequests },
		{ channel: "web", requests: row.webRequests },
		{ channel: "mobile", requests: row.mobileRequests },
		{ channel: "api", requests: Num.ReducerMax.combine(0, api) },
	]
	return Arr.sort(
		Arr.filter(counted, (entry) => entry.requests > 0),
		Order.flip(Order.mapInput(Order.Number, (entry: UserChannel) => entry.requests)),
	)
}

/**
 * Requests per hour (epoch seconds, as the rollup's `sumMap` returns them) in `buckets` equal slices
 * of the window, oldest first. An hour floored before the start lands in the first slice.
 */
export const bucketActivity = (
	hours: ReadonlyArray<number>,
	counts: ReadonlyArray<number>,
	window: Readonly<{ startMs: number; endMs: number }>,
	buckets: number = ACTIVITY_BUCKETS,
): ReadonlyArray<number> => {
	const span = Num.ReducerMax.combine(1, Num.subtract(window.endMs, window.startMs))
	const empty: ReadonlyArray<number> = Arr.makeBy(buckets, () => 0)
	return Arr.reduce(Arr.zip(hours, counts), empty, (sums, [hour, count]) => {
		const offset = Math.floor(
			Num.divideUnsafe(
				Num.multiply(Num.subtract(Num.multiply(hour, 1000), window.startMs), buckets),
				span,
			),
		)
		const index = Num.ReducerMin.combine(Num.decrement(buckets), Num.ReducerMax.combine(0, offset))
		return Arr.map(sums, (sum, i) => (i === index ? Num.sum(sum, count) : sum))
	})
}

const windowMs = (window: Readonly<{ startTime: string; endTime: string }>) => ({
	startMs: parseWarehouseDateTime(window.startTime),
	endMs: parseWarehouseDateTime(window.endTime),
})

/** A rollup read, `None` on a cluster that has not applied migration 0056. */
const rollupRead = <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
	read.pipe(
		Effect.asSome,
		Effect.catchIf(isMissingUserActivityHourly, () => Effect.succeed(Option.none<A>())),
	)

type IdentityRow = Readonly<{ name: string; email: string; nameAt: number; emailAt: number }>

/**
 * The newest non-empty name or email across the profile's sources, as the directory ranks them; on
 * a tie the earlier source (replays, then MCP spans, then spans and logs) wins.
 */
export const newestIdentity = (
	rows: ReadonlyArray<IdentityRow | undefined>,
	field: "name" | "email",
	at: "nameAt" | "emailAt",
): string | null => {
	const carried = Arr.filter(rows, (row): row is IdentityRow => row !== undefined && row[field] !== "")
	const newest = Arr.reduce(carried, Option.none<IdentityRow>(), (best, row) =>
		Option.match(best, {
			onNone: () => Option.some(row),
			onSome: (kept) => (row[at] > kept[at] ? Option.some(row) : best),
		}),
	)
	return Option.match(newest, { onNone: () => null, onSome: (row) => row[field] })
}

/** A person-properties read, empty on a cluster without migration 0071. */
const propertiesRead = <A, E, R>(
	read: Effect.Effect<ReadonlyArray<A>, E, R>,
): Effect.Effect<ReadonlyArray<A>, E, R> =>
	read.pipe(Effect.catchIf(isMissingPersonProperties, () => Effect.succeed<ReadonlyArray<A>>([])))

type Trait = Readonly<{ key: string; value: string }>
type PropertyState = Readonly<{ key: string; value: string; cleared: boolean; writtenAtMs: number }>

/**
 * A profile's traits, by key the newer of two sources: the latest session's traits (resolved by
 * session version) and the user's properties (`person_properties`). A session's traits are
 * stamped there at its start, so a key written at or before `sessionAtMs` reads from the session;
 * one written after it (a backend `set` or `unset`) reads from the properties, a cleared key not at all.
 */
export const mergeTraits = (
	session: Readonly<{ traits: ReadonlyArray<Trait>; atMs: number }>,
	properties: ReadonlyArray<PropertyState>,
): ReadonlyArray<Trait> => {
	const fromSession = new Map(Arr.map(session.traits, (trait) => [trait.key, trait.value] as const))
	const merged = Arr.flatMap(properties, (property): ReadonlyArray<Trait> => {
		const sessionValue = fromSession.get(property.key)
		if (sessionValue !== undefined && property.writtenAtMs <= session.atMs)
			return [{ key: property.key, value: sessionValue }]
		return property.cleared ? [] : [{ key: property.key, value: property.value }]
	})
	const held = new Set(Arr.map(properties, (property) => property.key))
	return [...merged, ...Arr.filter(session.traits, (trait) => !held.has(trait.key))]
}

/** A rollup identity read's one row, `None` on a cluster without migration 0056 or 0065. */
const identityRead = <A, E, R>(
	read: Effect.Effect<ReadonlyArray<A>, E, R>,
): Effect.Effect<Option.Option<A>, E, R> =>
	rollupRead(read).pipe(
		Effect.map((found) => Option.flatMap(found, (rows) => Option.fromNullishOr(rows[0]))),
		Effect.catchIf(isMissingUserActivityIdentity, () => Effect.succeedNone),
	)

/** A read over every source with the rollup, again without it on a cluster missing migration 0056. */
const withRollupFallback = <A, E, R>(
	scope: CH.UsersScope,
	empty: A,
	read: (scope: CH.UsersScope) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	read({ ...scope, activityRollup: true }).pipe(
		Effect.catchIf(isMissingUserActivityHourly, () => {
			const without: CH.UsersScope = { ...scope, activityRollup: false }
			return CH.hasUserSources(without) ? read(without) : Effect.succeed(empty)
		}),
	)

const loadScope = Effect.fn("UsersReads.scope")(function* (tenant: TenantContext, window: Window) {
	const warehouse = yield* WarehouseQueryService
	const params = { orgId: tenant.orgId, startTime: window.startTime, endTime: window.endTime }
	const [serviceRows, mcpRows] = yield* Effect.all(
		[
			warehouse.compiledQuery(tenant, CH.compile(CH.usersServiceNamespacesQuery(), params), {
				profile: "list",
				context: "usersServiceNamespaces",
			}),
			warehouse.compiledQuery(tenant, CH.compile(CH.mcpServicesQuery(), params), {
				profile: "list",
				context: "mcpServices",
			}),
		],
		{ concurrency: 2 },
	)
	const mcpServices = Arr.map(
		Arr.filter(mcpRows, (row) => row.serverSpans > 0),
		(row) => row.service,
	)
	const scope = resolveUsersScope(window.namespaces ?? [], serviceRows, mcpServices)
	yield* Effect.annotateCurrentSpan({
		"maple.users.namespaces": scope.namespaces.length,
		"maple.users.scoped_services": scope.services.length,
		"maple.users.mcp_services": mcpServices.length,
	})
	return scope
})

/**
 * Each listed group's name, keyed by id; a group no replay named is absent. Names only decorate
 * the ids, so a failed lookup leaves them out instead of failing the read.
 */
const readGroupNames = Effect.fn("UsersReads.groupNames")(function* (
	tenant: TenantContext,
	window: Readonly<{ startTime: string; endTime: string }>,
	groupIds: ReadonlyArray<string>,
	scope: CH.UsersScope,
) {
	const ids = Arr.dedupe(Arr.filter(groupIds, (id) => id !== ""))
	yield* Effect.annotateCurrentSpan({ "maple.users.groups": ids.length })
	if (ids.length === 0) return new Map<string, string>()
	const warehouse = yield* WarehouseQueryService
	const rows = yield* warehouse
		.compiledQuery(
			tenant,
			CH.compile(CH.usersGroupNamesQuery(ids, scope), {
				orgId: tenant.orgId,
				startTime: window.startTime,
				endTime: window.endTime,
			}),
			{ profile: "list", context: "usersGroupNames" },
		)
		.pipe(
			Effect.catch((error) =>
				Effect.as(Effect.annotateCurrentSpan({ "maple.users.group_names_failed": error._tag }), []),
			),
		)
	return new Map(Arr.map(rows, (row) => [row.groupId, row.groupName] as const))
})

/**
 * The newest rows a directory page ranks from, widened once when the filter leaves a page short.
 * Aggregating every user of a large org (millions in a week) exceeds the query memory limit.
 */
const RECENT_ROWS = [20_000, 200_000] as const

/**
 * How far back the unfiltered first page looks before ranking the whole window: a busy org fills it
 * from the last hour, reading one or two of the rollup's day partitions.
 */
const RECENT_SPANS_MS = [HOUR_MS, DAY_MS] as const

/** The most users a filter may match and still be read in full; `uniq` is exact up to 65536. */
const MATCHING_USERS_MAX = 50_000

/** The tie-breaking id of a cursor resuming below an empty first page; any id serves. */
const RESUME_USER_ID = "0"

interface ListPage<Row> {
	readonly rows: ReadonlyArray<Row>
	/**
	 * Set when the page holds every user above its floor but not a full page: more may rank below
	 * it, from this `toString` DateTime64 (the instant after the floor) down.
	 */
	readonly resume?: string
	/** The page's rollup totals, when its users were known before its rows. */
	readonly totals?: ReadonlyArray<UserTotals>
}

type UserTotals = CH.InferQueryOutput<ReturnType<typeof CH.userActivityTotalsQuery>>

/**
 * One directory page over a bounded set of users. The unfiltered first page names its users first,
 * from the newest slice that holds enough. A filter matching few users reads them all;
 * otherwise only the users active after the newest {@link RECENT_ROWS} rows, who outrank the rest.
 */
const listPage = <Row, E, R>(
	tenant: TenantContext,
	params: Readonly<{ orgId: TenantContext["orgId"]; startTime: string; endTime: string }>,
	scope: CH.UsersScope,
	filter: CH.UsersListFilter,
	limit: number,
	run: (bound: CH.UsersListBound | undefined) => Effect.Effect<ReadonlyArray<Row>, E, R>,
	readTotals: (userIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<UserTotals>, E, R>,
) =>
	Effect.gen(function* () {
		const warehouse = yield* WarehouseQueryService
		const whole = (bound: CH.UsersListBound | undefined): Effect.Effect<ListPage<Row>, E, R> =>
			Effect.map(run(bound), (rows) => ({ rows }))
		if (CH.usersListFiltered(filter)) {
			const matching = yield* warehouse
				.compiledQuery(tenant, CH.compile(CH.usersMatchingCountQuery(scope, filter), params), {
					profile: "list",
					context: "usersMatching",
				})
				.pipe(Effect.map(Arr.head))
			yield* Effect.annotateCurrentSpan({
				"maple.users.matching": Option.getOrElse(
					Option.map(matching, (row) => row.users),
					() => 0,
				),
			})
			if (Option.isSome(matching) && matching.value.users <= MATCHING_USERS_MAX)
				return yield* whole({ matching: true })
		}
		/** The page of the users seen in the window's last `spanMs`; none when they do not fill it. */
		const recent = (spanMs: number) =>
			Effect.gen(function* () {
				const { startMs, endMs } = windowMs(params)
				const sinceMs = Num.subtract(endMs, spanMs)
				// The rollup's first hour may begin before the window: only a later slice bounds it.
				const isWhole = sinceMs <= startMs
				const found = yield* warehouse.compiledQuery(
					tenant,
					CH.compile(
						CH.usersRecentIdsQuery(
							scope,
							Num.increment(limit),
							isWhole ? undefined : formatWarehouseDateTime(sinceMs),
						),
						params,
					),
					{ profile: "list", context: "usersRecentIds" },
				)
				const userIds = Arr.map(found, (row) => row.userId)
				if (!Arr.isReadonlyArrayNonEmpty(userIds))
					return isWhole ? Option.some<ListPage<Row>>({ rows: [] }) : Option.none<ListPage<Row>>()
				if (!isWhole && userIds.length <= limit) return Option.none<ListPage<Row>>()
				const [rows, totals] = yield* Effect.all([run({ userIds }), readTotals(userIds)], {
					concurrency: 2,
				})
				return Option.some<ListPage<Row>>({ rows, totals })
			})
		const isFirstUnfiltered = filter.after === undefined && !CH.usersListFiltered(filter)
		if (isFirstUnfiltered) {
			const [hour, day] = RECENT_SPANS_MS
			const page = yield* recent(hour).pipe(
				Effect.flatMap(Option.match({ onNone: () => recent(day), onSome: Effect.succeedSome })),
			)
			yield* Effect.annotateCurrentSpan({ "maple.users.list_recent": Option.isSome(page) })
			if (Option.isSome(page)) return page.value
		}
		/** The users active after the newest `rows` rows; none when the window holds fewer rows. */
		const ranked = (rows: number) =>
			warehouse
				.compiledQuery(tenant, CH.compile(CH.usersRecentFloorQuery(scope, filter, rows), params), {
					profile: "list",
					context: "usersRecentFloor",
				})
				.pipe(
					Effect.map(Arr.head),
					Effect.flatMap((floor) =>
						Option.isSome(floor) && floor.value.rows >= rows
							? Effect.asSome(
									Effect.map(run({ since: floor.value.floor }), (page): ListPage<Row> => ({
										rows: page,
										resume: floor.value.resume,
									})),
								)
							: Effect.succeedNone,
					),
				)
		// Fewer rows than that in the window: every user ranks, a cursor still bounds them.
		const everyone = () => whole(filter.after === undefined ? undefined : {})
		const [narrow, wide] = RECENT_ROWS
		// A whole day without a page of users says the narrow floor would not hold one either.
		if (!isFirstUnfiltered) {
			const first = yield* ranked(narrow)
			if (Option.isNone(first)) return yield* everyone()
			if (first.value.rows.length > limit) return { rows: first.value.rows }
		}
		yield* Effect.annotateCurrentSpan({ "maple.users.list_widened": true })
		const second = yield* ranked(wide)
		if (Option.isNone(second)) return yield* everyone()
		const page = second.value
		return page.rows.length > limit ? { rows: page.rows } : page
	})

export interface UsersListOptions {
	/** Answer each user's `topRoute`, else `null`: the costliest column, which the directory never shows. */
	readonly topRoutes?: boolean
}

export const readUsersList = Effect.fn("UsersReads.list")(function* (
	tenant: TenantContext,
	payload: UsersListRequest,
	options: UsersListOptions = {},
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const scope = yield* loadScope(tenant, payload)
	const filter = {
		...Option.match(Option.fromUndefinedOr(payload.search), {
			onNone: () => undefined,
			onSome: (search) => ({ search }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.hasErrors), {
			onNone: () => undefined,
			onSome: (hasErrors) => ({ hasErrors }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.hasReplay), {
			onNone: () => undefined,
			onSome: (hasReplay) => ({ hasReplay }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.groups), {
			onNone: () => undefined,
			onSome: (groups) => ({ groups }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.userPropertyFilters), {
			onNone: () => undefined,
			onSome: (userPropertyFilters) => ({ userProperties: userPropertyFilters }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.after), {
			onNone: () => undefined,
			onSome: (after) => ({ after }),
		}),
	}
	const params = { orgId: tenant.orgId, startTime: payload.startTime, endTime: payload.endTime }
	// The directory keeps one name per user, so a search also takes the ids whose MCP spans carry a
	// matching name or email that another source's newer one hides.
	const searchUserIds = (scope: CH.UsersScope) =>
		payload.search === undefined || scope.activityRollup !== true || mcpServersInScope(scope).length === 0
			? Effect.succeed([])
			: warehouse
					.compiledQuery(
						tenant,
						CH.compile(
							CH.usersMcpNameSearchQuery(
								mcpServersInScope(scope),
								payload.search,
								scope.namespaces,
							),
							params,
						),
						{ profile: "list", context: "usersMcpNameSearch" },
					)
					.pipe(Effect.map(Arr.map((row) => row.userId)))
	const limit = payload.limit ?? DEFAULT_LIMIT
	// One row of lookahead says whether a next page exists.
	const listRows = (
		scope: CH.UsersScope,
		filter: CH.UsersListFilter,
		bound: CH.UsersListBound | undefined,
	) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(CH.usersListQuery(scope, filter, Num.increment(limit), bound), params),
			{
				profile: "list",
				context: "usersList",
			},
		)
	const readTotals = (userIds: ReadonlyArray<string>) =>
		userIds.length === 0
			? Effect.succeed([])
			: rollupRead(
					warehouse.compiledQuery(
						tenant,
						CH.compile(
							CH.userActivityTotalsQuery({
								userIds,
								namespaces: scope.namespaces,
								topRoutes: options.topRoutes === true,
							}),
							params,
						),
						{ profile: "list", context: "userActivityTotals" },
					),
				).pipe(Effect.map((found) => Option.getOrElse(found, () => [])))
	const fetched = yield* withRollupFallback(scope, { rows: [], isUnnamed: false }, (scope) => {
		const page = (scope: CH.UsersScope, filter: CH.UsersListFilter) =>
			listPage(
				tenant,
				params,
				scope,
				filter,
				limit,
				(bound) => listRows(scope, filter, bound),
				readTotals,
			)
		const rollup = scope.activityRollup === true
		const channels = { ...scope, requestChannels: rollup }
		return Effect.flatMap(searchUserIds(scope), (searchUserIds) => {
			const searched = { ...filter, searchUserIds }
			// The page's MCP names are read only where the rollup lacks them: that scan is the slowest.
			const unnamed = (scope: CH.UsersScope) =>
				Effect.map(page(scope, searched), (found) => ({ ...found, isUnnamed: rollup }))
			return page({ ...channels, activityIdentity: rollup }, searched).pipe(
				Effect.map((found) => ({ ...found, isUnnamed: false })),
				// A rollup without migration 0065's identity: the users, named from replays and MCP only.
				Effect.catchIf(isMissingUserActivityIdentity, () => unnamed(channels)),
				// A rollup without migration 0058's channel counts: the users, without channels.
				Effect.catchIf(isMissingUserActivityChannels, () => unnamed(scope)),
			)
		})
	})
	const rows = fetched.rows.slice(0, limit)
	const last = rows.at(-1)
	// A partial page holds every user above its floor, not a full page: more may follow it, and
	// an empty one resumes just above the floor. No user that passes the filter has a lastSeen in
	// between, so the cursor's tie-breaking id excludes none of them.
	const next =
		fetched.rows.length > limit || (fetched.resume !== undefined && last !== undefined)
			? Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(last), (last) => ({
						lastSeen: last.lastSeenKey,
						userId: last.userId,
					})),
				)
			: Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(fetched.resume), (resume) => ({
						lastSeen: resume,
						userId: payload.after?.userId ?? RESUME_USER_ID,
					})),
				)
	// Where the rollup keeps no name, a page's unnamed users take the one their MCP spans carry.
	// A row missing either the name or the email takes the missing one from its MCP spans.
	const unnamed = Arr.map(
		Arr.filter(rows, (row) => row.name === "" || row.email === ""),
		(row) => row.userId,
	)
	const [totals, mcpNames, groupNames] = yield* Effect.all(
		[
			fetched.totals === undefined
				? readTotals(Arr.map(rows, (row) => row.userId))
				: Effect.succeed(fetched.totals),
			!fetched.isUnnamed || unnamed.length === 0 || mcpServersInScope(scope).length === 0
				? Effect.succeed([])
				: warehouse.compiledQuery(
						tenant,
						CH.compile(
							CH.usersMcpNamesQuery(mcpServersInScope(scope), unnamed, scope.namespaces),
							params,
						),
						{ profile: "list", context: "usersMcpNames" },
					),
			readGroupNames(
				tenant,
				payload,
				Arr.map(rows, (row) => row.groupId),
				scope,
			),
		],
		{ concurrency: 3 },
	)
	const totalsByUser = new Map(Arr.map(totals, (row) => [row.userId, row] as const))
	const namesByUser = new Map(Arr.map(mcpNames, (row) => [row.userId, row] as const))
	const window = windowMs(payload)
	const users = Arr.map(rows, (row): UserListItem => {
		const total = totalsByUser.get(row.userId)
		const named = namesByUser.get(row.userId)
		return {
			userId: row.userId,
			name: nullIfEmpty(row.name) ?? nullIfEmpty(named?.name ?? ""),
			email: nullIfEmpty(row.email) ?? nullIfEmpty(named?.email ?? ""),
			groupId: nullIfEmpty(row.groupId),
			groupName: groupNames.get(row.groupId) ?? null,
			namespaces: row.namespaces,
			firstSeenMs: toMs(row.firstSeen),
			lastSeenMs: toMs(row.lastSeen),
			sessions: row.sessions,
			errors: row.errors,
			requests: row.requests,
			topRoute: total === undefined ? null : nullIfEmpty(total.topRoute),
			activity:
				total === undefined
					? []
					: bucketActivity(total.requestHours, total.requestHourCounts, window),
			signals: signalsOf(row),
			channels: channelsOf(row),
		}
	})
	yield* Effect.annotateCurrentSpan({
		"maple.users.rows": users.length,
		"maple.users.with_requests": totals.length,
		"maple.users.mcp_named": mcpNames.length,
	})
	return new UsersListResponse({
		users,
		...Option.match(Option.fromUndefinedOr(next), {
			onNone: () => undefined,
			onSome: (next) => ({ next }),
		}),
	})
})

const GROUPS_LIMIT = 200

/** The directory grouped by `identify()` group, over the list's filters; the ungrouped row last. */
export const readUsersGroups = Effect.fn("UsersReads.groups")(function* (
	tenant: TenantContext,
	payload: UsersGroupsRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const scope = yield* loadScope(tenant, payload)
	const nowMs = yield* Clock.currentTimeMillis
	const filter = {
		...Option.match(Option.fromUndefinedOr(payload.search), {
			onNone: () => undefined,
			onSome: (search) => ({ search }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.hasErrors), {
			onNone: () => undefined,
			onSome: (hasErrors) => ({ hasErrors }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.hasReplay), {
			onNone: () => undefined,
			onSome: (hasReplay) => ({ hasReplay }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.groups), {
			onNone: () => undefined,
			onSome: (groups) => ({ groups }),
		}),
		...Option.match(Option.fromUndefinedOr(payload.userPropertyFilters), {
			onNone: () => undefined,
			onSome: (userPropertyFilters) => ({ userProperties: userPropertyFilters }),
		}),
	}
	const params = {
		orgId: tenant.orgId,
		startTime: payload.startTime,
		endTime: payload.endTime,
		activeSince: formatWarehouseDateTime(Num.subtract(nowMs, DAY_MS)),
	}
	// One row of lookahead says whether more groups exist. A search does not reach MCP span names
	// here, unlike the list: the group view counts users, it does not find one.
	const isFiltered = CH.usersListFiltered(filter)
	const readGroups = (scope: CH.UsersScope) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(
				CH.usersGroupsQuery(
					scope,
					filter,
					Num.increment(GROUPS_LIMIT),
					isFiltered ? "matching" : "grouped",
				),
				params,
			),
			{ profile: "aggregation", context: "usersGroups" },
		)
	// Unfiltered, the users in no group can be millions: one aggregate counts them, apart.
	const readUngrouped = (scope: CH.UsersScope) =>
		isFiltered
			? Effect.succeed([])
			: warehouse.compiledQuery(tenant, CH.compile(CH.usersUngroupedQuery(scope), params), {
					profile: "aggregation",
					context: "usersUngrouped",
				})
	const [fetched, ungrouped] = yield* withRollupFallback(scope, [[], []], (scope) =>
		Effect.all([readGroups(scope), readUngrouped(scope)], { concurrency: 2 }),
	)
	const rows = Arr.appendAll(
		Arr.take(fetched, GROUPS_LIMIT),
		Arr.filter(ungrouped, (row) => row.users > 0),
	)
	const names = yield* readGroupNames(
		tenant,
		payload,
		Arr.map(rows, (row) => row.groupId),
		scope,
	)
	const groups = Arr.map(rows, (row): UsersGroupItem => ({
		groupId: nullIfEmpty(row.groupId),
		groupName: names.get(row.groupId) ?? null,
		users: row.users,
		activeToday: row.activeToday,
		withErrors: row.withErrors,
		withReplay: row.withReplay,
		sessions: row.sessions,
		errors: row.errors,
		requests: row.requests,
		firstSeenMs: toMs(row.firstSeen),
		lastSeenMs: toMs(row.lastSeen),
	}))
	yield* Effect.annotateCurrentSpan({
		"maple.users.group_rows": groups.length,
		"maple.users.groups_truncated": fetched.length > GROUPS_LIMIT,
	})
	return new UsersGroupsResponse({
		groups: [
			...Arr.filter(groups, (group) => group.groupId !== null),
			...Arr.filter(groups, (group) => group.groupId === null),
		],
		truncated: fetched.length > GROUPS_LIMIT,
	})
})

export const readUsersFacets = Effect.fn("UsersReads.facets")(function* (
	tenant: TenantContext,
	payload: UsersFacetsRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const scope = yield* loadScope(tenant, payload)
	const nowMs = yield* Clock.currentTimeMillis
	const params = {
		orgId: tenant.orgId,
		startTime: payload.startTime,
		endTime: payload.endTime,
		activeSince: formatWarehouseDateTime(Num.subtract(nowMs, DAY_MS)),
	}
	// Under a pin the namespace facet would only repeat it, so it is skipped.
	const read = (scope: CH.UsersScope) =>
		Effect.all(
			[
				warehouse.compiledQuery(
					tenant,
					CH.compileUnion(
						CH.usersFacetsQuery(scope, scope.namespaces.length === 0 ? scope : undefined),
						params,
					),
					{ profile: "aggregation", context: "usersFacets" },
				),
				warehouse.compiledQuery(tenant, CH.compile(CH.usersSummaryQuery(scope), params), {
					profile: "aggregation",
					context: "usersSummary",
				}),
				warehouse.compiledQuery(tenant, CH.compile(CH.usersAnonymousVisitorsQuery(scope), params), {
					profile: "aggregation",
					context: "usersAnonymousVisitors",
				}),
			],
			{ concurrency: USERS_READ_CONCURRENCY },
		)
	const [facets, summary, anonymous] = yield* withRollupFallback(scope, [[], [], []], read)
	const options = (facetType: string) =>
		Arr.map(
			Arr.filter(facets, (row) => row.facetType === facetType),
			(row) => ({ name: row.name, count: row.count }),
		)
	const groups = options("group")
	const groupNames = yield* readGroupNames(
		tenant,
		payload,
		Arr.map(groups, (group) => group.name),
		scope,
	)
	const totals = summary[0]
	return new UsersFacetsResponse({
		namespaces: options("namespace"),
		groups: Arr.map(groups, (group) => ({ ...group, label: groupNames.get(group.name) ?? null })),
		withErrors: totals?.withErrors ?? 0,
		withReplay: totals?.withReplay ?? 0,
		identified: totals?.identified ?? 0,
		activeToday: totals?.activeToday ?? 0,
		anonymousVisitors: anonymous[0]?.anonymousVisitors ?? 0,
	})
})

/** Replay sessions and product events one user page lists at most, each. */
const USER_LIST_LIMIT = 100
const USER_EVENTS_LIMIT = 200
const SECOND_MS = 1000
/** Rows the merged Activity timeline keeps. */
const ACTIVITY_LIMIT = 200
/** Properties an event's detail line names when it has no page. */
const EVENT_DETAIL_PROPERTIES = 3
/** Properties one event row carries at most, and the characters each value keeps. */
const EVENT_PROPERTIES_LIMIT = 24
const EVENT_PROPERTY_LENGTH = 300
/** Requests and log lines the Traces and Logs tabs list at most. */
const USER_TRACES_LIMIT = 100
/** Operations the Traces tab's summary lists at most. */
const USER_OPERATIONS_LIMIT = 50
const USER_LOGS_LIMIT = 200
/** Failed or slow requests, and warnings, the Activity timeline takes at most, each. */
const NOTABLE_LIMIT = 50
/** A request at least this slow is notable on the timeline. */
export const SLOW_REQUEST_MS = 2000
/** OTel SeverityNumber of WARN: the timeline keeps warnings and worse. */
const WARN_SEVERITY = 13
/** Characters of a log body a timeline row keeps. */
const LOG_TITLE_LENGTH = 200

/** MCP servers one user page reads sessions from at most. */
const MCP_SESSION_SERVERS_LIMIT = 20

/** The MCP servers in scope: every one when unscoped, else those that emitted under the namespace. */
export const mcpServersInScope = (scope: CH.UsersScope): ReadonlyArray<string> =>
	scope.namespaces.length === 0
		? scope.mcpServices
		: Arr.filter(scope.mcpServices, (service) => scope.services.includes(service))

/** An event's detail line: its page, else its first properties as `key=value`. */
export const eventDetail = (
	pagePath: string,
	keys: ReadonlyArray<string>,
	values: ReadonlyArray<string>,
): string =>
	pagePath !== ""
		? pagePath
		: Arr.join(
				Arr.map(
					Arr.zip(keys, values).slice(0, EVENT_DETAIL_PROPERTIES),
					([key, value]) => `${key}=${value}`,
				),
				", ",
			)

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`

/** What the timeline merges: the activity read's rows, and the notable requests and log lines. */
export type ActivitySources = Readonly<{
	sessions: ReadonlyArray<UserSessionItem>
	events: ReadonlyArray<UserEventItem>
	mcpSessions: ReadonlyArray<UserMcpSessionItem>
	traces?: ReadonlyArray<UserTraceItem>
	logs?: ReadonlyArray<UserLogItem>
	issues?: ReadonlyArray<UserIssueItem>
}>

/** `GET /orders`: many SDKs name the span only `HTTP GET`, and its attributes carry the rest. */
export const requestTitle = ({ spanName, attributes }: UserTraceItem): string => {
	const first = (...keys: ReadonlyArray<string>) =>
		Arr.findFirst(
			Arr.map(keys, (key) => attributes[key] ?? ""),
			(value) => value !== "",
		)
	const method = first("http.method", "http.request.method")
	// A client span names the whole URL: its host says which service it called. Credentials, the
	// query and the fragment stay on the trace, as this title also reaches the API and MCP.
	const target = Option.map(
		first("http.route", "url.template", "url.path", "http.target", "url.full", "http.url"),
		Str.replace(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*@)?|[?#].*$/gi, ""),
	)
	return Str.includes("/")(spanName) || Option.isNone(method) || Option.isNone(target)
		? spanName
		: `${Str.toUpperCase(method.value)} ${target.value}`
}

const requestItem = (trace: UserTraceItem): UserActivityItem => {
	const failed = trace.status === "Error"
	return {
		kind: "request",
		atMs: trace.atMs,
		service: trace.service,
		title: requestTitle(trace),
		detail: Arr.join(
			[failed ? "Failed" : "Slow", `${Num.round(trace.durationMs, 0)} ms`, trace.service],
			" · ",
		),
		tone: failed ? "crit" : "warn",
		sessionId: null,
		traceId: trace.traceId,
		issueId: null,
	}
}

const logItem = (log: UserLogItem): UserActivityItem => ({
	kind: "log",
	atMs: log.atMs,
	service: log.service,
	title: Str.slice(0, LOG_TITLE_LENGTH)(log.body),
	detail: Arr.join([log.severity, log.service], " · "),
	tone: isErrorSeverity(log.severity) ? "crit" : "warn",
	sessionId: null,
	traceId: nullIfEmpty(log.traceId),
	issueId: null,
})

/** An issue the user hit, at its latest occurrence in the window; it opens the issue page. */
export const issueItem = (issue: UserIssueItem): UserActivityItem => ({
	kind: "error",
	atMs: issue.lastSeenMs,
	service: issue.service,
	// As the Errors tab names it: an occurrence with neither a type nor a message is "Unknown Error".
	title: issue.type !== "" ? issue.type : issue.message !== "" ? issue.message : "Unknown Error",
	detail: Arr.join(
		Arr.filter(
			[plural(issue.hits, "hit"), issue.service, issue.type === "" ? "" : issue.message],
			(part) => part !== "",
		),
		" · ",
	),
	tone: "crit",
	sessionId: null,
	traceId: null,
	issueId: issue.issueId,
})

/**
 * The Activity tab: replay sessions, product events, MCP sessions, the issues the user hit, failed or
 * slow requests and warn/error logs as one timeline, the latest first, capped at `limit`. Failures are `crit`.
 */
export const mergeActivity = (
	sources: ActivitySources,
	limit: number = ACTIVITY_LIMIT,
): ReadonlyArray<UserActivityItem> =>
	Arr.take(
		Arr.sort(
			[
				...Arr.map(sources.sessions, (session): UserActivityItem => ({
					kind: "session",
					atMs: session.startedMs,
					service: session.service,
					title: session.entryPath === "" ? "Session" : `Session on ${session.entryPath}`,
					detail: Arr.join(
						[
							plural(session.pages, "page"),
							plural(session.errors, "error"),
							...(session.device === "" ? [] : [session.device]),
						],
						" · ",
					),
					tone: session.errors > 0 ? "crit" : "neutral",
					sessionId: session.sessionId,
					traceId: null,
					issueId: null,
				})),
				...Arr.map(sources.events, (event): UserActivityItem => ({
					kind: "event",
					atMs: event.atMs,
					service: event.service,
					title: event.name,
					detail: Arr.join(
						Arr.filter([event.source, event.detail], (part) => part !== ""),
						" · ",
					),
					tone: "neutral",
					// Without a recording the row opens the event's trace, when it has one.
					sessionId: event.isRecorded || event.traceId === "" ? nullIfEmpty(event.sessionId) : null,
					traceId: nullIfEmpty(event.traceId),
					issueId: null,
				})),
				...Arr.map(sources.mcpSessions, (session): UserActivityItem => ({
					kind: "mcp",
					atMs: session.firstSeenMs,
					service: session.service,
					// A session that only connected (initialize, tools/list) says so, not "0 tool calls".
					title:
						session.calls === 0
							? `${session.client} connected`
							: `${plural(session.calls, "tool call")} from ${session.client}`,
					detail: Arr.join(
						[
							session.service,
							...(session.calls === 0
								? ["no tool calls"]
								: [
										plural(session.tools, "distinct tool"),
										...(session.errors === 0 ? [] : [`${session.errors} failed`]),
									]),
						],
						" · ",
					),
					tone: session.errors > 0 ? "crit" : "neutral",
					sessionId: session.sessionId,
					traceId: null,
					issueId: null,
				})),
				...Arr.map(sources.issues ?? [], issueItem),
				...Arr.map(sources.traces ?? [], requestItem),
				...Arr.map(sources.logs ?? [], logItem),
			],
			NEWEST_FIRST,
		),
		limit,
	)

const NEWEST_FIRST = Order.flip(Order.mapInput(Order.Number, (item: { atMs: number }) => item.atMs))

/** One source of the timeline: its rows, and how many it reads at most. */
type TimelineSource = Readonly<{ rows: ReadonlyArray<{ readonly atMs: number }>; limit: number }>

/**
 * Where the timeline stops being complete: a source that filled its limit may hold older rows than
 * its last one, one bounded by requests stops at `stoppedMs`, and the merge keeps only
 * `ACTIVITY_LIMIT`. `null` when every row was read.
 */
export const timelineFloor = (
	merged: ReadonlyArray<{ readonly atMs: number }>,
	total: number,
	sources: ReadonlyArray<TimelineSource>,
	stoppedMs: number | null = null,
): number | null => {
	const oldest = (rows: TimelineSource["rows"]) =>
		Num.ReducerMin.combineAll(Arr.map(rows, (row) => row.atMs))
	const floors = [
		...Arr.flatMap(sources, ({ rows, limit }) => (rows.length >= limit ? [oldest(rows)] : [])),
		...(total > merged.length ? [oldest(merged)] : []),
		...(stoppedMs === null ? [] : [stoppedMs]),
	]
	return floors.length === 0 ? null : Num.ReducerMax.combineAll(floors)
}

/**
 * The `before` of the next stretch: the floor rounded up to the second reads work in, so that second
 * is read whole. A second that alone fills a source is stepped past, or the timeline would never move.
 */
export const nextStretch = (floorMs: number, startMs: number, endMs: number): number | null => {
	const second = Num.multiply(Math.ceil(Num.divideUnsafe(floorMs, SECOND_MS)), SECOND_MS)
	const next = second < endMs ? second : Num.subtract(endMs, SECOND_MS)
	return next < startMs ? null : next
}

/** The issues the user hit; `None` where errors carry no user id. */
type IssueItems = Option.Option<ReadonlyArray<UserIssueItem>>

/** The scope's services for the issue reads: the namespace's services, or every one when unscoped. */
const resolvedServices = (scope: CH.UsersScope) => ({
	serviceNames: scope.namespaces.length > 0 ? scope.services : undefined,
})

/**
 * The scope and the user's issues: every detail read takes both. Unscoped, the issue read needs no
 * services, so the two run side by side; under a namespace it reuses the services the scope resolved.
 */
const scopeAndIssues = (tenant: TenantContext, payload: UserDetailRequest) =>
	(payload.namespaces ?? []).length === 0
		? Effect.all(
				[
					loadScope(tenant, payload),
					readUserIssueItems(tenant, payload, { serviceNames: undefined }),
				],
				{ concurrency: 2 },
			)
		: Effect.flatMap(loadScope(tenant, payload), (scope) =>
				Effect.all([
					Effect.succeed(scope),
					readUserIssueItems(tenant, payload, resolvedServices(scope)),
				]),
			)

const issuesResponse = (issues: IssueItems) =>
	new UserIssuesResponse({
		issues: Option.getOrElse(issues, () => []),
		attributed: Option.isSome(issues),
	})

/** What every overview half reads from: the scope, the user's issues and their rollup hours. */
const detailSources = (tenant: TenantContext, payload: UserDetailRequest) =>
	Effect.map(
		Effect.all(
			[scopeAndIssues(tenant, payload), readSlices(tenant, payload), readRollupCovers(tenant, payload)],
			{ concurrency: 3 },
		),
		([[scope, issues], slices, isCovered]): DetailSources => ({
			// A rollup that began inside the window says nothing of the hours before it.
			scope: Option.match(
				Option.filter(slices, () => isCovered),
				{ onNone: () => scope, onSome: (rows) => mcpScopeOf(scope, rows) },
			),
			issues,
			slices,
		}),
	)

type Slices = ReadonlyArray<CH.UserActivitySliceOutput>
/** `slices` is `None` on a cluster without the rollup. */
type DetailSources = Readonly<{ scope: CH.UsersScope; issues: IssueItems; slices: Option.Option<Slices> }>

/** The scope with only the MCP servers the user's spans reached, so an MCP read skips every other. */
export const mcpScopeOf = (scope: CH.UsersScope, slices: Slices): CH.UsersScope => ({
	...scope,
	mcpServices: Arr.filter(scope.mcpServices, (server) =>
		Arr.some(slices, (slice) => slice.serviceName === server && slice.spanCount > 0),
	),
})

/** One user's identity and totals, resolving the scope first. */
export const readUserProfile = (tenant: TenantContext, payload: UserDetailRequest) =>
	Effect.flatMap(detailSources(tenant, payload), (sources) => profileIn(tenant, payload, sources))

/** One user's sessions, events, MCP sessions and timeline, resolving the scope first. */
export const readUserActivity = (
	tenant: TenantContext,
	payload: UserActivityRequest,
	options: ActivityOptions = {},
) =>
	Effect.flatMap(detailSources(tenant, payload), (sources) => activityIn(tenant, payload, sources, options))

/** The user page's first paint: the profile, the activity and the issues over one set of sources. */
export const readUserOverview = Effect.fn("UsersReads.overview")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest,
	options: ActivityOptions = {},
) {
	const sources = yield* detailSources(tenant, payload)
	const [{ profile }, activity] = yield* Effect.all(
		[profileIn(tenant, payload, sources), activityIn(tenant, payload, sources, options)],
		{ concurrency: 2 },
	)
	return new UserOverviewResponse({ profile, activity, issues: issuesResponse(sources.issues) })
})

const detailParams = (tenant: TenantContext, payload: UserDetailRequest | UserRowsRequest) => ({
	orgId: tenant.orgId,
	startTime: payload.startTime,
	endTime: payload.endTime,
	userId: payload.userId,
})

const EMPTY_PROFILE = new UserProfileResponse({ profile: null })

/** The entries of a query's parallel `keys` and `counts`, without the unnamed one. */
const countsOf = (keys: ReadonlyArray<string> = [], counts: ReadonlyArray<number> = []) =>
	Arr.filter(Arr.zip(keys, counts), ([key]) => key !== "")

/** Services the profile lists at most. */
const PROFILE_SERVICES_LIMIT = 50

/** A source's rows per service, labelled with the namespace the scope resolved for it. */
export const serviceSignals = (
	scope: CH.UsersScope,
	counts: ReadonlyArray<readonly [service: string, signals: number]>,
): ReadonlyArray<UserService> => {
	const namespaces = new Map(scope.serviceNamespaces)
	return Arr.map(counts, ([service, signals]) => ({
		service,
		namespace: namespaces.get(service) ?? "",
		signals,
	}))
}

/**
 * Services touched: each source's signals summed per (service, namespace), the busiest first. One
 * with only child spans of the user counts no signals, and is listed last.
 */
export const mergeServices = (signals: ReadonlyArray<UserService>): ReadonlyArray<UserService> => {
	const byKey = Arr.groupBy(signals, (row) => `${row.service}\u0000${row.namespace}`)
	const merged = Arr.map(Rec.values(byKey), (rows): UserService => ({
		...Arr.headNonEmpty(rows),
		signals: Num.sumAll(Arr.map(rows, (row) => row.signals)),
	}))
	return Arr.take(
		Arr.sort(merged, Order.flip(Order.mapInput(Order.Number, (service: UserService) => service.signals))),
		PROFILE_SERVICES_LIMIT,
	)
}

/** The rollup counts MCP requests too, so each server adds only those from before it began. */
export const unindexedMcp = (mcp: ReadonlyArray<UserService>, rollup: Slices): ReadonlyArray<UserService> =>
	Arr.filter(
		Arr.map(mcp, (server) => {
			const own = Arr.filter(rollup, (row) => row.serviceName === server.service)
			return {
				...server,
				signals: Num.subtract(server.signals, Num.sumAll(Arr.map(own, (row) => row.requestCount))),
			}
		}),
		(server) => server.signals > 0,
	)

/** Devices the profile lists at most. */
const PROFILE_DEVICES_LIMIT = 10

/** The browsers and systems the user's sessions ran on, the most used first. */
export const devicesOf = (keys: ReadonlyArray<string> = [], counts: ReadonlyArray<number> = []) => {
	const devices = Arr.map(Arr.zip(keys, counts), ([key, sessions]) => {
		const [browser, os = ""] = Str.split(CH.DEVICE_SEPARATOR)(key)
		return { browser, os, sessions }
	})
	return Arr.take(
		Arr.sort(
			Arr.filter(devices, ({ browser, os }) => browser !== "" || os !== ""),
			Order.flip(Order.mapInput(Order.Number, (device: { sessions: number }) => device.sessions)),
		),
		PROFILE_DEVICES_LIMIT,
	)
}

const profileIn = Effect.fn("UsersReads.profile")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest,
	{ scope, issues, slices }: DetailSources,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const params = detailParams(tenant, payload)
	const readsServices = CH.readsServiceSources(scope)
	const readsMcp = scope.mcpServices.length > 0
	const userScope = { userId: payload.userId, namespaces: scope.namespaces }
	const [replay, events, mcp, visitors, summary, issueTotalsRow, identity, properties] = yield* Effect.all(
		[
			readsServices
				? warehouse.compiledQuery(tenant, CH.compile(CH.userReplayProfileQuery(scope), params), {
						profile: "aggregation",
						context: "userReplayProfile",
					})
				: Effect.succeed([]),
			readsServices
				? warehouse.compiledQuery(tenant, CH.compile(CH.userEventsSummaryQuery(scope), params), {
						profile: "aggregation",
						context: "userEventsSummary",
					})
				: Effect.succeed([]),
			readsMcp
				? warehouse.compiledQuery(tenant, CH.compile(CH.userMcpSummaryQuery(scope), params), {
						profile: "aggregation",
						context: "userMcpSummary",
					})
				: Effect.succeed([]),
			warehouse.compiledQuery(tenant, CH.compile(CH.userVisitorIdsQuery(), params), {
				profile: "list",
				context: "userVisitorIds",
			}),
			rollupRead(
				warehouse.compiledQuery(tenant, CH.compile(CH.userActivitySummaryQuery(userScope), params), {
					profile: "aggregation",
					context: "userActivitySummary",
				}),
			),
			readUserIssueTotalsRow(tenant, payload, resolvedServices(scope)),
			// The identity spans and logs carried; none on a cluster without migration 0065.
			identityRead(
				warehouse.compiledQuery(tenant, CH.compile(CH.userActivityIdentityQuery(userScope), params), {
					profile: "list",
					context: "userActivityIdentity",
				}),
			),
			// Current values, not windowed.
			propertiesRead(
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.personPropertyStatesQuery({ kind: "user", ids: [payload.userId] }), params),
					{ profile: "list", context: "userPersonProperties" },
				),
			),
		],
		{ concurrency: USERS_READ_CONCURRENCY },
	)
	const sessions = replay[0]?.sessions ?? 0
	const eventCount = events[0]?.events ?? 0
	const mcpRequests = mcp[0]?.requests ?? 0
	// `None` when the cluster has no rollup: the request figures are then unknown, not zero.
	const activity = Option.flatMap(summary, (rows) => Option.fromNullishOr(rows[0]))
	const spanCount = Option.match(activity, { onNone: () => 0, onSome: (row) => row.spanCount })
	const logCount = Option.match(activity, { onNone: () => 0, onSome: (row) => row.logCount })
	// `None` when `error_events` predates `UserId`: the issue figures are then unknown, not zero.
	const issueTotals = Option.flatMap(issues, (items) =>
		Option.map(issueTotalsRow, (row) => userIssueTotals(row, items.length)),
	)
	const hitCount = Option.match(issueTotals, { onNone: () => 0, onSome: (totals) => totals.hits })
	yield* Effect.annotateCurrentSpan({
		"maple.users.sessions": sessions,
		"maple.users.events": eventCount,
		"maple.users.mcp_requests": mcpRequests,
		"maple.users.spans": spanCount,
		"maple.users.logs": logCount,
		"maple.users.activity_rollup": Option.isSome(summary),
		"maple.users.issue_hits": hitCount,
	})
	if (
		sessions === 0 &&
		eventCount === 0 &&
		mcpRequests === 0 &&
		spanCount === 0 &&
		logCount === 0 &&
		hitCount === 0
	)
		return EMPTY_PROFILE
	// Each source's bounds, only from sources that saw the user (an empty aggregate is the epoch).
	const seen = [
		...(sessions > 0 && replay[0] !== undefined ? [replay[0]] : []),
		...(eventCount > 0 && events[0] !== undefined ? [events[0]] : []),
		...(mcpRequests > 0 && mcp[0] !== undefined ? [mcp[0]] : []),
		...Option.toArray(Option.filter(activity, (row) => Num.sum(row.spanCount, row.logCount) > 0)),
	]
	const issueItems = Option.getOrElse(issues, () => [])
	const rollup = Option.getOrElse(slices, () => [])
	const firstSeens = [
		...Arr.map(seen, (row) => toMs(row.firstSeen)),
		...Arr.map(issueItems, (item) => item.firstSeenMs),
	]
	const lastSeens = [
		...Arr.map(seen, (row) => toMs(row.lastSeen)),
		...Arr.map(issueItems, (item) => item.lastSeenMs),
	]
	const groupId = nullIfEmpty(replay[0]?.groupId ?? "")
	// The group's latest name, as the list reads it; the user's own session's name if the lookup has none.
	const sessionGroupName = groupId === null ? null : nullIfEmpty(replay[0]?.groupName ?? "")
	const profileGroupName =
		groupId === null
			? null
			: ((yield* readGroupNames(tenant, payload, [groupId], scope)).get(groupId) ?? sessionGroupName)
	const traitKeys = replay[0]?.traitKeys ?? []
	const traitValues = replay[0]?.traitValues ?? []
	const requestFigure = <A>(read: (row: CH.UserActivitySummaryOutput) => A): A | null =>
		Option.match(activity, {
			onNone: () => null,
			onSome: (row) => (row.requestCount === 0 ? null : read(row)),
		})
	const countFigure = (read: (row: CH.UserActivitySummaryOutput) => number): number | null =>
		Option.match(activity, { onNone: () => null, onSome: read })
	const profile: UserProfileItem = {
		userId: payload.userId,
		name: newestIdentity([replay[0], mcp[0], Option.getOrUndefined(identity)], "name", "nameAt"),
		email: newestIdentity([replay[0], mcp[0], Option.getOrUndefined(identity)], "email", "emailAt"),
		groupId,
		groupName: profileGroupName,
		traits: mergeTraits(
			{
				traits: Arr.map(Arr.zip(traitKeys, traitValues), ([key, value]) => ({ key, value })),
				atMs: replay[0] === undefined ? 0 : toMs(replay[0].traitsAt),
			},
			Arr.map(properties, (row) => ({
				key: row.key,
				value: row.value,
				cleared: row.cleared === 1,
				writtenAtMs: row.writtenAtMs,
			})),
		),
		visitorIds: Arr.map(visitors, (row) => row.visitorId),
		firstSeenMs: Num.ReducerMin.combineAll(firstSeens),
		lastSeenMs: Num.ReducerMax.combineAll(lastSeens),
		sessions,
		recordedMs: replay[0]?.recordedMs ?? 0,
		replayErrors: replay[0]?.errors ?? 0,
		events: eventCount,
		distinctEvents: events[0]?.distinctEvents ?? 0,
		mcpRequests,
		mcpCalls: mcp[0]?.calls ?? 0,
		devices: devicesOf(replay[0]?.devices, replay[0]?.deviceSessions),
		country: nullIfEmpty(replay[0]?.country ?? ""),
		services: mergeServices([
			...serviceSignals(scope, countsOf(replay[0]?.services, replay[0]?.serviceSessions)),
			...serviceSignals(scope, countsOf(events[0]?.services, events[0]?.serviceEvents)),
			...Arr.map(rollup, (row): UserService => ({
				service: row.serviceName,
				namespace: row.serviceNamespace,
				signals: Num.sum(row.requestCount, row.logCount),
			})),
			...unindexedMcp(
				serviceSignals(scope, countsOf(mcp[0]?.services, mcp[0]?.serviceRequests)),
				rollup,
			),
		]),
		signals: signalsOf({
			sessions,
			events: eventCount,
			mcpSpans: mcpRequests,
			spans: spanCount,
			logLines: logCount,
		}),
		requests: countFigure((row) => row.requestCount),
		failedRate: requestFigure((row) => Num.divideUnsafe(row.failedRequestCount, row.requestCount)),
		p95Ms: requestFigure((row) => row.p95DurationMs),
		traces: countFigure((row) => row.traceCount),
		logs: countFigure((row) => row.logCount),
		issues: Option.getOrNull(Option.map(issueTotals, (totals) => totals.issues)),
		issueHits: Option.getOrNull(Option.map(issueTotals, (totals) => totals.hits)),
		topRoute: Option.getOrNull(Option.flatMap(activity, (row) => Option.fromNullishOr(row.topRoutes[0]))),
		activity: Option.match(activity, {
			onNone: () => [],
			onSome: (row) =>
				Num.sum(row.spanCount, row.logCount) === 0
					? []
					: bucketActivity(row.requestHours, row.requestHourCounts, windowMs(payload)),
		}),
	}
	return new UserProfileResponse({ profile })
})

const deviceOf = (browser: string, os: string): string =>
	Arr.join(
		Arr.filter([browser, os], (part) => part !== ""),
		" · ",
	)

/** One service's active hour: how many rows a read would list from it, and the requests it scans past. */
export type ActiveHour = Readonly<{ serviceName: string; atMs: number; rows: number; requests: number }>

/** What a raw read opens: the services, the window, and the stretches of active hours inside it. */
export type RawWindow = Readonly<{
	serviceNames: ReadonlyArray<string>
	startTime: string
	endTime: string
	stretches: ReadonlyArray<readonly [start: string, end: string]>
	/** Where the read stopped short of the window's oldest matching hour, and why; `null` when it did not. */
	stopped: Readonly<{ atMs: number; by: "rows" | "requests" }> | null
}>

type HourLimits = Readonly<{
	/** Stop once the hours read hold this many rows. */
	rows?: number
	/** Stop once they hold this many of the user's requests: a machine user sends tens of thousands an hour. */
	requests?: number
}>

/** Requests one read scans at most, about four hours of the busiest machine user seen. */
const SCANNED_REQUESTS_MAX = 150_000

/** Time ranges one raw read lists at most; beyond it, the closest ones are joined. */
const STRETCHES_MAX = 40

type Stretch = readonly [startMs: number, endMs: number]

/** Joins stretches no further apart than `gapMs`, doubling it until at most `STRETCHES_MAX` are left. */
const joinStretches = (stretches: ReadonlyArray<Stretch>, gapMs = 0): ReadonlyArray<Stretch> => {
	const joined = Arr.reduce(stretches, Arr.empty<Stretch>(), (done, [start, end]) =>
		Option.match(Arr.last(done), {
			onNone: () => [[start, end] as const],
			onSome: ([lastStart, lastEnd]) =>
				Num.subtract(start, lastEnd) <= gapMs
					? [...Arr.dropRight(done, 1), [lastStart, end] as const]
					: [...done, [start, end] as const],
		}),
	)
	return joined.length <= STRETCHES_MAX
		? joined
		: joinStretches(joined, Num.ReducerMax.combine(HOUR_MS, Num.multiply(gapMs, 2)))
}

/**
 * The newest hours that hold what a read lists, until `limits` are met; `null` when none does, so
 * the read is skipped. An hour the window cuts counts no rows, as only some of them may be inside.
 */
export const rawWindow = (
	active: ReadonlyArray<ActiveHour>,
	window: Readonly<{ startTime: string; endTime: string }>,
	limits: HourLimits = {},
): RawWindow | null => {
	const { startMs, endMs } = windowMs(window)
	const inWindow = Arr.filter(
		active,
		(hour) => hour.rows > 0 && hour.atMs <= endMs && Num.sum(hour.atMs, HOUR_MS) > startMs,
	)
	const byHour = Arr.sort(
		Arr.map(Rec.values(Arr.groupBy(inWindow, (hour) => `${hour.atMs}`)), (hours) => {
			const { atMs } = Arr.headNonEmpty(hours)
			const covered = Num.divideUnsafe(
				Num.subtract(
					Num.ReducerMin.combine(endMs, Num.sum(atMs, HOUR_MS)),
					Num.ReducerMax.combine(startMs, atMs),
				),
				HOUR_MS,
			)
			return {
				atMs,
				serviceNames: Arr.map(hours, (hour) => hour.serviceName),
				rows: covered < 1 ? 0 : Num.sumAll(Arr.map(hours, (hour) => hour.rows)),
				requests: Num.multiply(covered, Num.sumAll(Arr.map(hours, (hour) => hour.requests))),
			}
		}),
		Order.flip(Order.mapInput(Order.Number, (hour: { atMs: number }) => hour.atMs)),
	)
	const [, before] = Arr.mapAccum(byHour, { rows: 0, requests: 0 }, (total, hour) => [
		{ rows: Num.sum(total.rows, hour.rows), requests: Num.sum(total.requests, hour.requests) },
		{ hour, total },
	])
	const read = Arr.takeWhile(
		before,
		({ total }) =>
			total.rows < (limits.rows ?? Infinity) && total.requests < (limits.requests ?? Infinity),
	)
	if (!Arr.isReadonlyArrayNonEmpty(read)) return null
	const oldestMs = Arr.lastNonEmpty(read).hour.atMs
	const stretches = joinStretches(
		Arr.reverse(Arr.map(read, ({ hour }): Stretch => [hour.atMs, Num.sum(hour.atMs, HOUR_MS)])),
	)
	return {
		serviceNames: Arr.dedupe(Arr.flatMap(read, ({ hour }) => hour.serviceNames)),
		startTime: formatWarehouseDateTime(Num.ReducerMax.combine(startMs, oldestMs)),
		// The read is inclusive, so the next hour's start keeps a span in the last hour's final second.
		endTime: formatWarehouseDateTime(
			Num.ReducerMin.combine(endMs, Num.sum(Arr.headNonEmpty(read).hour.atMs, HOUR_MS)),
		),
		// One stretch is what the start and end already say.
		stretches:
			stretches.length < 2
				? []
				: Arr.map(
						stretches,
						([start, end]) =>
							[formatWarehouseDateTime(start), formatWarehouseDateTime(end)] as const,
					),
		stopped: Option.getOrNull(
			Option.map(Arr.get(before, read.length), ({ total }) => ({
				atMs: oldestMs,
				by: total.rows < (limits.rows ?? Infinity) ? ("requests" as const) : ("rows" as const),
			})),
		),
	}
}

type SliceHour = Readonly<{
	requests: number
	failed: number
	slowestMs: number
	logs: number
	warnLogs: number
}>

/** Every active hour of the slices, counting as rows what `rowsOf` finds in it. */
export const activeHours = (slices: Slices, rowsOf: (hour: SliceHour) => number): ReadonlyArray<ActiveHour> =>
	Arr.flatMap(slices, (slice) =>
		Arr.map(slice.hours, (at, i) => {
			const requests = slice.hourRequests[i] ?? 0
			return {
				serviceName: slice.serviceName,
				atMs: Num.multiply(at, SECOND_MS),
				rows: rowsOf({
					requests,
					failed: slice.hourFailedRequests[i] ?? 0,
					slowestMs: slice.hourSlowestMs[i] ?? 0,
					logs: slice.hourLogs[i] ?? 0,
					warnLogs: slice.hourWarnLogs[i] ?? 0,
				}),
				requests,
			}
		}),
	)

/** Failed requests, or one when the hour only holds a slow one: how many were slow is not known. */
export const notableRequests = (hour: SliceHour): number =>
	// The digest keeps 32-bit floats, so an hour within a hundredth of the bar is read too.
	hour.failed > 0 ? hour.failed : hour.slowestMs >= Num.multiply(SLOW_REQUEST_MS, 0.99) ? 1 : 0

/** The user's rollup slices in the namespace scope; `None` on a cluster without the rollup. */
const readSlices = Effect.fn("UsersReads.slices")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest | UserRowsRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const slices = yield* rollupRead(
		warehouse.compiledQuery(
			tenant,
			CH.compile(
				CH.userActivitySlicesQuery({ userId: payload.userId, namespaces: payload.namespaces ?? [] }),
				{ orgId: tenant.orgId, startTime: payload.startTime, endTime: payload.endTime },
			),
			{ profile: "list", context: "userActivitySlices" },
		),
	)
	yield* Effect.annotateCurrentSpan({
		"maple.users.activity_rollup": Option.isSome(slices),
		"maple.users.slices": Option.match(slices, { onNone: () => 0, onSome: (rows) => rows.length }),
	})
	return slices
})

/**
 * Whether the rollup held this org's spans before the window: one still filling forward does not.
 * It only saves reads, so a failed check counts as no.
 */
const readRollupCovers = Effect.fn("UsersReads.rollupCovers")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const rows = yield* rollupRead(
		warehouse.compiledQuery(
			tenant,
			CH.compile(CH.userActivityCoverageQuery(), {
				orgId: tenant.orgId,
				startTime: payload.startTime,
			}),
			{ profile: "list", context: "userActivityCoverage" },
		),
	).pipe(
		Effect.catch((error) =>
			Effect.as(
				Effect.annotateCurrentSpan({ "maple.users.rollup_covers_failed": error._tag }),
				Option.none(),
			),
		),
	)
	const isCovered = Option.exists(rows, Arr.isReadonlyArrayNonEmpty)
	yield* Effect.annotateCurrentSpan({ "maple.users.rollup_covers": isCovered })
	return isCovered
})

const SEVERITY_LEVELS = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"] as const

/** The SDK's severity text, else the OTel level of its number (1-4 TRACE ... 21-24 FATAL). */
export const severityOf = (text: string, number: number): string =>
	text !== ""
		? text
		: number < 1
			? "UNSPECIFIED"
			: (SEVERITY_LEVELS[
					Num.ReducerMin.combine(5, Math.floor(Num.divideUnsafe(Num.decrement(number), 4)))
				] ?? "FATAL")

const isErrorSeverity = (severity: string): boolean =>
	Arr.contains(["ERROR", "FATAL", "CRITICAL", "EMERGENCY", "ALERT"], Str.toUpperCase(severity))

const pageOf = <A>(rows: ReadonlyArray<A>, limit: number) => ({
	rows: Arr.take(rows, limit),
	hasMore: rows.length > limit,
})

type RowsPage = Readonly<{ limit: number; offset: number }>

/** One row past the page, so `pageOf` knows whether another page follows. */
const lookahead = (payload: UserRowsRequest, limit: number): RowsPage => ({
	limit: Num.increment(limit),
	offset: payload.offset ?? 0,
})

/** Only `"false"` says no replay: sessions from before the marker carry `""`. */
const isRecorded = (marker: string) => marker !== "false"

const toSessionItem = (row: CH.SessionReplaysListOutput): UserSessionItem => {
	const startedMs = toMs(row.startTime)
	const lastMs = row.lastActivityAt === null ? startedMs : toMs(row.lastActivityAt)
	return {
		sessionId: row.sessionId,
		service: row.serviceName,
		startedMs,
		durationMs: row.durationMs ?? Num.ReducerMax.combine(0, Num.subtract(lastMs, startedMs)),
		pages: row.pageViews,
		errors: row.errorCount,
		entryPath: row.entryPath,
		device: deviceOf(row.browserName, row.osName),
		browser: row.browserName,
		os: row.osName,
		country: row.country,
		clicks: row.clickCount,
		isRecorded: isRecorded(row.recorded),
		status: row.status,
		lastActivityMs: lastMs,
	}
}

const readSessionRows = Effect.fn("UsersReads.sessionRows")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest | UserRowsRequest,
	scope: CH.UsersScope,
	page: RowsPage,
) {
	if (!CH.readsServiceSources(scope)) return []
	const warehouse = yield* WarehouseQueryService
	const rows = yield* warehouse.compiledQuery(
		tenant,
		CH.compile(
			CH.sessionReplaysListQuery({
				userId: payload.userId,
				...(scope.namespaces.length > 0 && { serviceNames: scope.services }),
				...page,
			}),
			detailParams(tenant, payload),
		),
		{ profile: "list", context: "userSessions" },
	)
	return Arr.map(rows, toSessionItem)
})

const readEventRows = Effect.fn("UsersReads.eventRows")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest | UserRowsRequest,
	scope: CH.UsersScope,
	page: RowsPage,
) {
	if (!CH.readsServiceSources(scope)) return []
	const warehouse = yield* WarehouseQueryService
	const rows = yield* warehouse.compiledQuery(
		tenant,
		CH.compile(CH.userEventsQuery(scope, page.limit, page.offset), detailParams(tenant, payload)),
		{ profile: "list", context: "userEvents" },
	)
	return Arr.map(rows, (row): UserEventItem => ({
		atMs: toMs(row.timestamp),
		name: row.name,
		source: row.source,
		service: row.service,
		detail: eventDetail(row.pagePath, row.propertyKeys, row.propertyValues),
		pagePath: row.pagePath,
		host: row.host,
		properties: Arr.map(
			Arr.take(Arr.zip(row.propertyKeys, row.propertyValues), EVENT_PROPERTIES_LIMIT),
			([key, value]) => ({ key, value: Str.slice(0, EVENT_PROPERTY_LENGTH)(value) }),
		),
		sessionId: row.sessionId,
		isRecorded: isRecorded(row.recorded),
		traceId: row.traceId,
	}))
})

/** The Sessions tab: the user's replay sessions, newest first. */
export const readUserSessions = Effect.fn("UsersReads.sessions")(function* (
	tenant: TenantContext,
	payload: UserRowsRequest,
) {
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.users.offset": payload.offset ?? 0 })
	const scope = yield* loadScope(tenant, payload)
	const read = yield* readSessionRows(tenant, payload, scope, lookahead(payload, USER_LIST_LIMIT))
	const { rows, hasMore } = pageOf(read, USER_LIST_LIMIT)
	yield* Effect.annotateCurrentSpan({ "maple.users.sessions": rows.length })
	return new UserSessionsResponse({ sessions: rows, hasMore })
})

/** The Events tab: the user's product events, newest first. */
export const readUserEvents = Effect.fn("UsersReads.events")(function* (
	tenant: TenantContext,
	payload: UserRowsRequest,
) {
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.users.offset": payload.offset ?? 0 })
	const scope = yield* loadScope(tenant, payload)
	const read = yield* readEventRows(tenant, payload, scope, lookahead(payload, USER_EVENTS_LIMIT))
	const { rows, hasMore } = pageOf(read, USER_EVENTS_LIMIT)
	yield* Effect.annotateCurrentSpan({ "maple.users.events": rows.length })
	return new UserEventsResponse({ events: rows, hasMore })
})

const toTraceItem = (row: CH.UserTraceOutput): UserTraceItem => ({
	traceId: row.traceId,
	spanId: row.spanId,
	atMs: toMs(row.timestamp),
	spanName: row.spanName,
	service: row.serviceName,
	durationMs: row.durationMs,
	status: row.statusCode,
	isRoot: row.isRoot === 1,
	spanKind: row.spanKind,
	attributes: Rec.filter(row.attributes, (value) => value !== ""),
})

const toOperationItem = (row: CH.UserOperationOutput): UserOperationItem => ({
	service: row.serviceName,
	spanName: row.spanName,
	method: row.method,
	host: row.host,
	route: row.route,
	requests: row.requestCount,
	errors: row.errorCount,
	p50Ms: row.p50DurationMs ?? 0,
	p95Ms: row.p95DurationMs ?? 0,
	lastSeenMs: toMs(row.lastSeen),
})

/** The user's requests per operation, over the newest hours one read can scan. */
const readOperationRows = Effect.fn("UsersReads.operationRows")(function* (
	tenant: TenantContext,
	payload: UserRowsRequest,
	slices: Slices,
) {
	const window = rawWindow(
		activeHours(slices, (hour) => hour.requests),
		payload,
		{ requests: SCANNED_REQUESTS_MAX },
	)
	if (window === null) return { operations: [], sinceMs: null }
	const warehouse = yield* WarehouseQueryService
	const rows = yield* warehouse.compiledQuery(
		tenant,
		CH.compile(
			CH.userOperationsQuery({
				userId: payload.userId,
				namespaces: payload.namespaces ?? [],
				serviceNames: window.serviceNames,
				stretches: window.stretches,
				limit: USER_OPERATIONS_LIMIT,
			}),
			{ orgId: tenant.orgId, startTime: window.startTime, endTime: window.endTime },
		),
		{ profile: "list", context: "userOperations" },
	)
	return { operations: Arr.map(rows, toOperationItem), sinceMs: window.stopped?.atMs ?? null }
})

const toLogItem = (row: CH.UserLogOutput): UserLogItem => ({
	atMs: toMs(row.timestamp),
	severity: severityOf(row.severityText, row.severityNumber),
	service: row.serviceName,
	body: row.body,
	traceId: row.traceId,
	spanId: row.spanId,
})

type RawReadOptions = RowsPage & Readonly<{ notable: boolean; requests?: number }>

/** Rows from the newest hours, and where a read bounded by requests stopped (`null`: it did not). */
type RawRows<A> = Readonly<{ rows: ReadonlyArray<A>; stoppedMs: number | null }>

/**
 * Reads the hours expected to fill the page. A page they leave short (the rollup counts a retried
 * insert twice) reads again without that limit, so it never ends early.
 */
const readNewest = <A, E, R>(
	active: ReadonlyArray<ActiveHour>,
	window: Readonly<{ startTime: string; endTime: string }>,
	options: RowsPage & Readonly<{ requests?: number }>,
	read: (window: RawWindow) => Effect.Effect<ReadonlyArray<A>, E, R>,
): Effect.Effect<RawRows<A>, E, R> => {
	const bound = options.requests === undefined ? {} : { requests: options.requests }
	const readIn = (raw: RawWindow | null): Effect.Effect<RawRows<A>, E, R> =>
		raw === null
			? Effect.succeed({ rows: [], stoppedMs: null })
			: Effect.flatMap(read(raw), (rows) =>
					raw.stopped?.by === "rows" && rows.length < options.limit
						? readIn(rawWindow(active, window, bound))
						: Effect.succeed({
								rows,
								stoppedMs: raw.stopped?.by === "requests" ? raw.stopped.atMs : null,
							}),
				)
	return readIn(rawWindow(active, window, { ...bound, rows: Num.sum(options.offset, options.limit) }))
}

const readTraceRows = Effect.fn("UsersReads.traceRows")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest | UserRowsRequest,
	slices: Slices,
	options: RawReadOptions,
) {
	const warehouse = yield* WarehouseQueryService
	const read = (window: RawWindow) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(
				CH.userTracesQuery({
					userId: payload.userId,
					namespaces: payload.namespaces ?? [],
					serviceNames: window.serviceNames,
					stretches: window.stretches,
					limit: options.limit,
					offset: options.offset,
					...(options.notable && { notableSlowerThanMs: SLOW_REQUEST_MS }),
				}),
				{ orgId: tenant.orgId, startTime: window.startTime, endTime: window.endTime },
			),
			{ profile: "list", context: options.notable ? "userNotableTraces" : "userTraces" },
		)
	const { rows, stoppedMs } = yield* readNewest(
		activeHours(slices, options.notable ? notableRequests : (hour) => hour.requests),
		payload,
		options,
		read,
	)
	return { rows: Arr.map(rows, toTraceItem), stoppedMs }
})

const readLogRows = Effect.fn("UsersReads.logRows")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest | UserRowsRequest,
	slices: Slices,
	options: RawReadOptions,
) {
	const warehouse = yield* WarehouseQueryService
	const read = (window: RawWindow) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(
				CH.userLogsQuery({
					userId: payload.userId,
					namespaces: payload.namespaces ?? [],
					serviceNames: window.serviceNames,
					stretches: window.stretches,
					limit: options.limit,
					offset: options.offset,
					...(options.notable && { minSeverity: WARN_SEVERITY }),
				}),
				{ orgId: tenant.orgId, startTime: window.startTime, endTime: window.endTime },
			),
			{ profile: "list", context: options.notable ? "userNotableLogs" : "userLogs" },
		)
	const { rows } = yield* readNewest(
		activeHours(slices, options.notable ? (hour) => hour.warnLogs : (hour) => hour.logs),
		payload,
		options,
		read,
	)
	return Arr.map(rows, toLogItem)
})

/** The Traces tab: the user's requests, newest first, read only where the rollup saw them. */
export const readUserTraces = Effect.fn("UsersReads.traces")(function* (
	tenant: TenantContext,
	payload: UserRowsRequest,
) {
	const page = lookahead(payload, USER_TRACES_LIMIT)
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.users.offset": page.offset })
	const slices = yield* Effect.map(
		readSlices(tenant, payload),
		Option.getOrElse((): Slices => []),
	)
	const [{ rows: read }, { operations, sinceMs }] = yield* Effect.all(
		[
			readTraceRows(tenant, payload, slices, { ...page, notable: false }),
			// The summary covers the whole window, so a further page does not read it again.
			page.offset === 0
				? readOperationRows(tenant, payload, slices)
				: Effect.succeed({ operations: [], sinceMs: null }),
		],
		{ concurrency: 2 },
	)
	const { rows: traces, hasMore } = pageOf(read, USER_TRACES_LIMIT)
	yield* Effect.annotateCurrentSpan({
		"maple.users.traces": traces.length,
		"maple.users.operations": operations.length,
		"maple.users.operations_capped": sinceMs !== null,
	})
	return new UserTracesResponse({
		traces,
		operations,
		hasMore,
		...(sinceMs !== null && { operationsSinceMs: sinceMs }),
	})
})

/** The Logs tab: the user's log lines, newest first, read only where the rollup saw them. */
export const readUserLogs = Effect.fn("UsersReads.logs")(function* (
	tenant: TenantContext,
	payload: UserRowsRequest,
) {
	const page = lookahead(payload, USER_LOGS_LIMIT)
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.users.offset": page.offset })
	const slices = yield* Effect.map(
		readSlices(tenant, payload),
		Option.getOrElse((): Slices => []),
	)
	const read = yield* readLogRows(tenant, payload, slices, { ...page, notable: false })
	const { rows: logs, hasMore } = pageOf(read, USER_LOGS_LIMIT)
	yield* Effect.annotateCurrentSpan({ "maple.users.logs": logs.length })
	return new UserLogsResponse({ logs, hasMore })
})

/** A daily rollup read, `None` on a cluster that has not applied migration 0070. */
const dailyRollupRead = <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
	read.pipe(
		Effect.asSome,
		Effect.catchIf(isMissingUserActivityDaily, () => Effect.succeedNone),
	)

/** Replays (which scope events to a namespace) are kept 30 days, so a namespaced calendar resolves its services over those. */
const CALENDAR_SCOPE_MS = Num.multiply(30, DAY_MS)

/**
 * The activity calendar: the user's active days over the request's window (a year), requests and
 * sessions from `user_activity_daily`, events from `product_events`, merged per UTC day.
 */
export const readUserCalendar = Effect.fn("UsersReads.calendar")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const namespaces = payload.namespaces ?? []
	const scope: CH.UsersScope =
		namespaces.length === 0
			? { namespaces, services: [], serviceNamespaces: [], mcpServices: [] }
			: yield* loadScope(tenant, {
					startTime: formatWarehouseDateTime(
						Num.subtract(parseWarehouseDateTime(payload.endTime), CALENDAR_SCOPE_MS),
					),
					endTime: payload.endTime,
					namespaces,
				})
	const params = detailParams(tenant, payload)
	const [activity, events] = yield* Effect.all(
		[
			dailyRollupRead(
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.userActivityDaysQuery({ userId: payload.userId, namespaces }), params),
					{ profile: "list", context: "userActivityDays" },
				),
			),
			CH.readsServiceSources(scope)
				? warehouse.compiledQuery(tenant, CH.compile(CH.userEventDaysQuery(scope), params), {
						profile: "list",
						context: "userEventDays",
					})
				: Effect.succeed([]),
		],
		{ concurrency: 2 },
	)
	const days = mergeCalendarDays(
		Option.getOrElse(activity, () => []),
		events,
	)
	yield* Effect.annotateCurrentSpan({
		"maple.users.calendar_days": days.length,
		"maple.users.daily_rollup": Option.isSome(activity),
	})
	return new UserCalendarResponse({ days, indexed: Option.isSome(activity) })
})

/** The rollup's days and the events' days as one row per day, oldest first. */
export const mergeCalendarDays = (
	activity: ReadonlyArray<CH.UserActivityDayOutput>,
	events: ReadonlyArray<Readonly<{ day: string; events: number }>>,
): ReadonlyArray<UserCalendarDay> => {
	const empty = { requests: 0, failedRequests: 0, errorLogs: 0, sessions: 0, events: 0 }
	const byDay = new Map<string, UserCalendarDay>()
	Arr.forEach(activity, (row) =>
		byDay.set(row.day, {
			...empty,
			day: row.day,
			requests: row.requestCount,
			failedRequests: row.failedRequestCount,
			errorLogs: row.errorLogCount,
			sessions: row.sessionCount,
		}),
	)
	Arr.forEach(events, (row) => {
		const day = byDay.get(row.day) ?? { ...empty, day: row.day }
		byDay.set(row.day, { ...day, events: row.events })
	})
	return Arr.sort(
		[...byDay.values()],
		Order.mapInput(Order.String, (day: UserCalendarDay) => day.day),
	)
}

/** `readsEveryRequest`: no scan bound, for a caller that cannot continue from `olderThan`. */
export type ActivityOptions = Readonly<{ readsEveryRequest?: boolean }>

/** The timeline's failed or slow requests and warn/error log lines. */
const readNotable = Effect.fn("UsersReads.notable")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest,
	slices: Slices,
	{ readsEveryRequest = false }: ActivityOptions,
) {
	const options = { limit: NOTABLE_LIMIT, offset: 0, notable: true }
	// Slow requests can be hours of scanning apart, so the page stops and offers the rest.
	const bound = readsEveryRequest ? {} : { requests: SCANNED_REQUESTS_MAX }
	return yield* Effect.all(
		[
			readTraceRows(tenant, payload, slices, { ...options, ...bound }),
			readLogRows(tenant, payload, slices, options),
		],
		{ concurrency: 2 },
	)
})

const activityIn = Effect.fn("UsersReads.activity")(function* (
	tenant: TenantContext,
	payload: UserActivityRequest,
	{ scope, issues, slices }: DetailSources,
	options: ActivityOptions = {},
) {
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	// A user page stitches sessions from at most this many servers, so its read stays bounded.
	const servers = Arr.take(mcpServersInScope(scope), MCP_SESSION_SERVERS_LIMIT)
	const window = { startTime: payload.startTime, endTime: payload.endTime }
	const before = payload.before ?? payload.endTime
	const stretch = { ...payload, endTime: before }
	const [sessions, events, mcpSessions, [notable, notableLogs]] = yield* Effect.all(
		[
			readSessionRows(tenant, stretch, scope, { limit: USER_LIST_LIMIT, offset: 0 }),
			readEventRows(tenant, stretch, scope, { limit: USER_EVENTS_LIMIT, offset: 0 }),
			Effect.map(
				readUserMcpSessions(tenant, window, {
					services: servers,
					user: payload.userId,
					namespaces: scope.namespaces,
					limit: USER_MCP_SESSIONS_LIMIT,
				}),
				Arr.map((session): UserMcpSessionItem => ({
					service: session.service,
					sessionId: session.sessionId,
					source: session.source,
					client: session.client,
					kind: session.kind,
					requests: session.requests,
					calls: session.calls,
					errors: session.errors,
					tools: session.tools,
					firstSeenMs: session.firstSeenMs,
					lastSeenMs: session.lastSeenMs,
				})),
			),
			readNotable(
				tenant,
				stretch,
				Option.getOrElse(slices, () => []),
				options,
			),
		],
		{ concurrency: 4 },
	)
	const notableTraces = notable.rows
	yield* Effect.annotateCurrentSpan({
		"maple.users.sessions": sessions.length,
		"maple.users.events": events.length,
		"maple.users.mcp_sessions": mcpSessions.length,
		"maple.users.mcp_servers": servers.length,
		"maple.users.notable_requests": notableTraces.length,
		"maple.users.notable_logs": notableLogs.length,
	})
	// Issues and MCP sessions total the whole window, so each lands in one stretch with its full count.
	const beforeMs = parseWarehouseDateTime(before)
	const inStretch = (atMs: number) => payload.before === undefined || atMs <= beforeMs
	const issueRows = Arr.filter(
		Option.getOrElse(issues, () => []),
		(issue) => inStretch(issue.lastSeenMs),
	)
	const mcpRows = Arr.filter(mcpSessions, (session) => inStretch(session.firstSeenMs))
	const timeline = mergeActivity({
		sessions,
		events,
		mcpSessions: mcpRows,
		traces: notableTraces,
		logs: notableLogs,
		issues: issueRows,
	})
	const sources = [
		{ rows: Arr.map(sessions, (session) => ({ atMs: session.startedMs })), limit: USER_LIST_LIMIT },
		{ rows: events, limit: USER_EVENTS_LIMIT },
		{ rows: notableTraces, limit: NOTABLE_LIMIT },
		{ rows: notableLogs, limit: NOTABLE_LIMIT },
	]
	const total = Num.sumAll([
		...Arr.map(sources, ({ rows }) => rows.length),
		issueRows.length,
		mcpRows.length,
	])
	const floorMs = timelineFloor(timeline, total, sources, notable.stoppedMs)
	const next =
		floorMs === null ? null : nextStretch(floorMs, parseWarehouseDateTime(payload.startTime), beforeMs)
	return new UserActivityResponse({
		sessions,
		events,
		mcpSessions,
		activity: timeline,
		...(next !== null && { olderThan: formatWarehouseDateTime(next) }),
	})
})

/** The Errors tab: the issues the user hit, most hits first; unattributed on an older cluster. */
export const readUserIssues = Effect.fn("UsersReads.issues")(function* (
	tenant: TenantContext,
	payload: UserDetailRequest,
) {
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const issues = yield* readUserIssueItems(tenant, payload)
	return issuesResponse(issues)
})
