// The warehouse reads behind the users pages (`/users`, `/users/$userId`). The API returns epoch-ms times.

import { Effect, Schema, Option } from "effect"
import {
	EndUserId,
	ServiceNamespace,
	UserDetailRequest,
	UsersAnalyticsInterval,
	UsersAnalyticsIntervalRequest,
	UsersAnalyticsRequest,
	UsersFacetsRequest,
	UsersGroupsRequest,
	UsersListRequest,
} from "@maple/domain/http"
import { MapleInternalHttp } from "./warehouse-services"
import { WarehouseDateTimeString, decodeInput, runWarehouseQuery } from "./effect-utils"

/** The API's own bounds, so an over-long value is a load error here instead of a throw in its request class. */
export const USERS_SEARCH_MAX_LENGTH = 200
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(USERS_SEARCH_MAX_LENGTH))

const UsersWindowInput = Schema.Struct({
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
	/** The namespaces in effect: the org pin, else the rail's picks. */
	namespaces: Schema.optional(Schema.Array(ServiceNamespace).check(Schema.isMaxLength(50))),
})
export type UsersWindowInput = typeof UsersWindowInput.Encoded

const UsersListInput = Schema.Struct({
	...UsersWindowInput.fields,
	search: Schema.optional(text),
	hasErrors: Schema.optional(Schema.Boolean),
	hasReplay: Schema.optional(Schema.Boolean),
	groups: Schema.optional(
		Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))).check(
			Schema.isMaxLength(50),
		),
	),
	limit: Schema.optional(Schema.Number),
})
export type UsersListInput = typeof UsersListInput.Encoded

/** Absent or empty filters stay absent on the wire. */
const windowOf = (input: typeof UsersWindowInput.Type) => ({
	startTime: input.startTime,
	endTime: input.endTime,
	...(input.namespaces !== undefined && input.namespaces.length > 0 && { namespaces: input.namespaces }),
})

export const listUsers = Effect.fn("Users.list")(function* ({ data }: { data: UsersListInput }) {
	const input = yield* decodeInput(UsersListInput, data, "listUsers")
	return yield* runWarehouseQuery("listUsers", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.list({
				payload: new UsersListRequest({
					...windowOf(input),
					...Option.match(Option.fromUndefinedOr(input.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...(input.hasErrors === true && { hasErrors: true }),
					...(input.hasReplay === true && { hasReplay: true }),
					...(input.groups !== undefined && input.groups.length > 0 && { groups: input.groups }),
					...Option.match(Option.fromUndefinedOr(input.limit), {
						onNone: () => undefined,
						onSome: (limit) => ({ limit }),
					}),
				}),
			})
		}),
	)
})

const UsersGroupsInput = Schema.Struct({
	...UsersWindowInput.fields,
	search: UsersListInput.fields.search,
	hasErrors: UsersListInput.fields.hasErrors,
	hasReplay: UsersListInput.fields.hasReplay,
	groups: UsersListInput.fields.groups,
})
export type UsersGroupsInput = typeof UsersGroupsInput.Encoded

/** The directory grouped by `identify()` group, over the list's filters. */
export const listUserGroups = Effect.fn("Users.groups")(function* ({ data }: { data: UsersGroupsInput }) {
	const input = yield* decodeInput(UsersGroupsInput, data, "listUserGroups")
	return yield* runWarehouseQuery("listUserGroups", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.groups({
				payload: new UsersGroupsRequest({
					...windowOf(input),
					...Option.match(Option.fromUndefinedOr(input.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...(input.hasErrors === true && { hasErrors: true }),
					...(input.hasReplay === true && { hasReplay: true }),
					...(input.groups !== undefined && input.groups.length > 0 && { groups: input.groups }),
				}),
			})
		}),
	)
})

export const getUsersFacets = Effect.fn("Users.facets")(function* ({ data }: { data: UsersWindowInput }) {
	const input = yield* decodeInput(UsersWindowInput, data, "usersFacets")
	return yield* runWarehouseQuery("usersFacets", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.facets({ payload: new UsersFacetsRequest(windowOf(input)) })
		}),
	)
})

const UserDetailInput = Schema.Struct({ ...UsersWindowInput.fields, userId: EndUserId })
type UserDetailInput = typeof UserDetailInput.Encoded

const detailRequest = (input: typeof UserDetailInput.Type) =>
	new UserDetailRequest({ ...windowOf(input), userId: input.userId })

/** The user page's first paint: the profile and the activity in one request, over one scope read. */
export const getUserOverview = Effect.fn("Users.overview")(function* ({ data }: { data: UserDetailInput }) {
	const input = yield* decodeInput(UserDetailInput, data, "userOverview")
	return yield* runWarehouseQuery("userOverview", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.overview({ payload: detailRequest(input) })
		}),
	)
})

/** One user's requests (entry-point spans), the latest first; read only where the rollup saw them. */
export const getUserTraces = Effect.fn("Users.traces")(function* ({ data }: { data: UserDetailInput }) {
	const input = yield* decodeInput(UserDetailInput, data, "userTraces")
	return yield* runWarehouseQuery("userTraces", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.traces({ payload: detailRequest(input) })
		}),
	)
})

/** One user's log lines, the latest first; read only where the rollup saw them. */
export const getUserLogs = Effect.fn("Users.logs")(function* ({ data }: { data: UserDetailInput }) {
	const input = yield* decodeInput(UserDetailInput, data, "userLogs")
	return yield* runWarehouseQuery("userLogs", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.logs({ payload: detailRequest(input) })
		}),
	)
})

/** The user's active days over a year, for the activity calendar. */
export const getUserCalendar = Effect.fn("Users.calendar")(function* ({ data }: { data: UserDetailInput }) {
	const input = yield* decodeInput(UserDetailInput, data, "userCalendar")
	return yield* runWarehouseQuery("userCalendar", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.calendar({ payload: detailRequest(input) })
		}),
	)
})

// The analytics view (`/users?view=analytics`).

const UsersAnalyticsInput = Schema.Struct({
	...UsersWindowInput.fields,
	/** The picked services, under the namespaces in effect. */
	services: Schema.optional(
		Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))).check(
			Schema.isMaxLength(50),
		),
	),
})
export type UsersAnalyticsInput = typeof UsersAnalyticsInput.Encoded

const UsersAnalyticsIntervalInput = Schema.Struct({
	...UsersAnalyticsInput.fields,
	interval: UsersAnalyticsInterval,
})
export type UsersAnalyticsIntervalInput = typeof UsersAnalyticsIntervalInput.Encoded

const scopeOf = (input: typeof UsersAnalyticsInput.Type) => ({
	...windowOf(input),
	...(input.services !== undefined && input.services.length > 0 && { services: input.services }),
})

/** Active users per day over the window, and the days-active spread of its last 28 days. */
export const getUsersActivity = Effect.fn("Users.analyticsActivity")(function* ({
	data,
}: {
	data: UsersAnalyticsInput
}) {
	const input = yield* decodeInput(UsersAnalyticsInput, data, "usersActivity")
	return yield* runWarehouseQuery("usersActivity", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.analyticsActivity({
				payload: new UsersAnalyticsRequest(scopeOf(input)),
			})
		}),
	)
})

/** Each bucket's new, reactivated and retained users, and the ones who left. */
export const getUsersLifecycle = Effect.fn("Users.analyticsLifecycle")(function* ({
	data,
}: {
	data: UsersAnalyticsIntervalInput
}) {
	const input = yield* decodeInput(UsersAnalyticsIntervalInput, data, "usersLifecycle")
	return yield* runWarehouseQuery("usersLifecycle", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.analyticsLifecycle({
				payload: new UsersAnalyticsIntervalRequest({ ...scopeOf(input), interval: input.interval }),
			})
		}),
	)
})

/** Cohorts by first-seen interval, and how many of each came back in the intervals after. */
export const getUsersRetention = Effect.fn("Users.analyticsRetention")(function* ({
	data,
}: {
	data: UsersAnalyticsIntervalInput
}) {
	const input = yield* decodeInput(UsersAnalyticsIntervalInput, data, "usersRetention")
	return yield* runWarehouseQuery("usersRetention", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.analyticsRetention({
				payload: new UsersAnalyticsIntervalRequest({ ...scopeOf(input), interval: input.interval }),
			})
		}),
	)
})

/** The namespaces and services with active users, for the analytics rail; `namespaces` is the org pin. */
export const getUsersScopes = Effect.fn("Users.analyticsScopes")(function* ({
	data,
}: {
	data: UsersWindowInput
}) {
	const input = yield* decodeInput(UsersWindowInput, data, "usersScopes")
	return yield* runWarehouseQuery("usersScopes", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.usersInternal.analyticsScopes({
				payload: new UsersFacetsRequest(windowOf(input)),
			})
		}),
	)
})
