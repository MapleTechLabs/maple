// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit users pages drew before they were removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Result } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import {
	fixtureActivity,
	fixtureLifecycle,
	fixtureNoActivity,
	fixtureRetention,
	fixtureScopes,
} from "./fixture-analytics"
import {
	fixtureFacets,
	fixtureGroups,
	fixtureUser,
	fixtureUsers,
	type FixtureUserAnswers,
	MAYA_ANSWERS,
	MAYA_CALENDAR,
} from "./fixture-api"
import { SOLO_DETAIL, USER_DETAIL, USERS_NOW } from "./fixture-week"
import type { Search as DetailSearch } from "./detail-search"
import type { Search as ListSearch } from "./list-search"
import {
	userDetailFixtureLayer,
	userDetailFixtureProps,
	usersListFixtureLayer,
	usersListFixtureProps,
} from "./fixtures"
import { UserDetailPageNoDeps } from "./UserDetailPage"
import { UsersListPageNoDeps } from "./UsersListPage"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

type Answer<A> = Result.Result<A, LoadFailure> | null
const ok = <A>(value: A): Answer<A> => Result.succeed(value)
const failed: Answer<never> = Result.fail(failure)

const presenceAll = { status: "present", lastSeenMs: USERS_NOW } as const
const PRESENT = { traces: presenceAll, sessions: presenceAll, product_events: presenceAll }
const ABSENT_ONE = { status: "absent", lastSeenMs: null } as const
const NOTHING = { traces: ABSENT_ONE, sessions: ABSENT_ONE, product_events: ABSENT_ONE }

type ListAnswers = Readonly<{
	users?: Answer<ReturnType<typeof fixtureUsers>>
	groups?: Answer<Readonly<{ groups: ReturnType<typeof fixtureGroups>; truncated: boolean }>>
	facets?: Answer<ReturnType<typeof fixtureFacets>>
	presence?: typeof PRESENT | typeof NOTHING | null
	activity?: Answer<ReturnType<typeof fixtureActivity>>
	retention?: Answer<ReturnType<typeof fixtureRetention>>
	lifecycle?: Answer<ReturnType<typeof fixtureLifecycle>>
	scopes?: Answer<ReturnType<typeof fixtureScopes>>
}>

/** A read answered as given, failed, or still out. */
const effectOf = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> =>
	answer === undefined || answer === null ? Effect.never : Effect.fromResult(answer)

const nativeListHtml = (search: ListSearch, answers: ListAnswers, pinned: string | null = null) =>
	componentHtml(
		UsersListPageNoDeps,
		usersListFixtureProps("org_parity", search, pinned),
		usersListFixtureLayer({
			users: () => Effect.map(effectOf(answers.users), (users) => ({ users })),
			groups: () => effectOf(answers.groups),
			facets: () => effectOf(answers.facets),
			presence: () =>
				answers.presence === undefined || answers.presence === null
					? Effect.never
					: Effect.succeed(answers.presence),
			activity: () => effectOf(answers.activity),
			retention: () => effectOf(answers.retention),
			lifecycle: () => effectOf(answers.lifecycle),
			scopes: () => effectOf(answers.scopes),
		}),
	)

const usersOf = (search: ListSearch, pinned: string | null = null) => {
	const namespaces = pinned === null ? (search.namespaces ?? []) : [pinned]
	return fixtureUsers({ ...search, search: search.q, namespaces })
}

const groupsOf = (search: ListSearch, truncated = false) => ok({ groups: fixtureGroups(search), truncated })

const loadedList = (search: ListSearch, pinned: string | null = null): ListAnswers => ({
	users: ok(usersOf(search, pinned)),
	groups: groupsOf({ groups: search.groups }),
	facets: ok(fixtureFacets(pinned === null ? [] : [pinned])),
	presence: PRESENT,
})

const CUSTOM = { startTime: "2026-11-01 00:00:00", endTime: "2026-11-02 00:00:00" }

/** The quarter the analytics view opens on, as the fixture clock resolves it. */
const QUARTER = { startTime: "2026-08-04 00:00:00", endTime: "2026-11-04 13:04:00" }
const MONTH = { startTime: "2026-10-05 00:00:00", endTime: "2026-11-04 13:04:00" }

type Scope = Readonly<{ namespaces?: ReadonlyArray<string>; services?: ReadonlyArray<string> }>

const analytics = (
	interval: "day" | "week" | "month",
	range = QUARTER,
	scope: Scope = {},
	pinned: string | null = null,
): ListAnswers => {
	const window = { ...range, ...scope }
	return {
		scopes: ok(fixtureScopes({ ...range, namespaces: pinned === null ? [] : [pinned] })),
		activity: ok(fixtureActivity(window)),
		retention: ok(fixtureRetention(window, interval)),
		lifecycle: ok(fixtureLifecycle(window, interval === "week" ? "day" : interval)),
		presence: PRESENT,
	}
}

/** Each list state: its search, its answers and its org pin. */
const LIST_STATES: ReadonlyArray<readonly [string, ListSearch, ListAnswers, string | null]> = [
	["analytics-loading", { view: "analytics" }, { presence: PRESENT }, null],
	["analytics-loaded", { view: "analytics" }, analytics("week"), null],
	[
		"analytics-scoped",
		{ view: "analytics", namespaces: ["payments"], services: ["checkout-api"] },
		analytics("week", QUARTER, { namespaces: ["payments"], services: ["checkout-api"] }),
		null,
	],
	[
		"analytics-pinned",
		{ view: "analytics", namespaces: ["payments"] },
		analytics("week", QUARTER, { namespaces: ["storefront"] }, "storefront"),
		"storefront",
	],
	[
		"analytics-scope-empty",
		{ view: "analytics", services: ["export-service"] },
		{ ...analytics("week"), activity: ok(fixtureNoActivity(QUARTER)) },
		null,
	],
	["analytics-scopes-failed", { view: "analytics" }, { ...analytics("week"), scopes: failed }, null],
	["analytics-daily", { view: "analytics", retention: "day", ...MONTH }, analytics("day", MONTH), null],
	[
		"analytics-monthly",
		{ view: "analytics", retention: "month", lifecycle: "month" },
		analytics("month"),
		null,
	],
	[
		"analytics-failed",
		{ view: "analytics" },
		{ activity: failed, retention: failed, lifecycle: failed, presence: PRESENT },
		null,
	],
	["analytics-retention-failed", { view: "analytics" }, { ...analytics("week"), retention: failed }, null],
	[
		"analytics-nobody",
		{ view: "analytics" },
		{
			activity: ok(fixtureNoActivity(QUARTER)),
			retention: ok(fixtureRetention(QUARTER, "week")),
			presence: PRESENT,
		},
		null,
	],
	["list-loading", {}, {}, null],
	["list-facets-loading", {}, { users: ok(usersOf({})), presence: PRESENT }, null],
	["list-facets-failed", {}, { users: ok(usersOf({})), facets: failed, presence: PRESENT }, null],
	["list-failed", {}, { users: failed, facets: ok(fixtureFacets([])), presence: PRESENT }, null],
	["list-loaded", {}, loadedList({}), null],
	[
		"list-filtered",
		{ q: "a", hasErrors: true, namespaces: ["storefront"] },
		loadedList({ q: "a", hasErrors: true, namespaces: ["storefront"] }),
		null,
	],
	["list-one-group", { groups: ["grp_northwind"] }, loadedList({ groups: ["grp_northwind"] }), null],
	[
		"list-two-groups",
		{ groups: ["grp_northwind", "grp_globex"] },
		loadedList({ groups: ["grp_northwind", "grp_globex"] }),
		null,
	],
	["list-pinned", {}, loadedList({}, "storefront"), "storefront"],
	["list-custom-range", CUSTOM, loadedList(CUSTOM), null],
	[
		"list-grouped",
		{ groupBy: "group" },
		{ groups: groupsOf({}), facets: ok(fixtureFacets([])), presence: PRESENT },
		null,
	],
	[
		"list-grouped-truncated",
		{ groupBy: "group", hasReplay: true },
		{ groups: groupsOf({ hasReplay: true }, true), facets: ok(fixtureFacets([])), presence: PRESENT },
		null,
	],
	[
		"list-grouped-failed",
		{ groupBy: "group" },
		{ groups: failed, facets: ok(fixtureFacets([])), presence: PRESENT },
		null,
	],
	["list-empty", {}, { users: ok([]), facets: ok(fixtureFacets([])), presence: PRESENT }, null],
	[
		"list-empty-month",
		{ timePreset: "1mo" },
		{ users: ok([]), facets: ok(fixtureFacets([])), presence: PRESENT },
		null,
	],
	[
		"list-empty-no-telemetry",
		{},
		{ users: ok([]), facets: ok(fixtureFacets([])), presence: NOTHING },
		null,
	],
	["list-empty-presence-loading", {}, { users: ok([]), facets: ok(fixtureFacets([])) }, null],
	[
		"list-filtered-empty",
		{ q: "zzz", hasReplay: true },
		{ users: ok([]), facets: ok(fixtureFacets([])), presence: PRESENT },
		null,
	],
	[
		"list-grouped-empty",
		{ groupBy: "group" },
		{ groups: ok({ groups: [], truncated: false }), facets: ok(fixtureFacets([])), presence: PRESENT },
		null,
	],
]

type DetailAnswers = Readonly<{
	overview?: Answer<FixtureUserAnswers> | "not-found"
	traces?: Answer<FixtureUserAnswers["traces"]>
	logs?: Answer<FixtureUserAnswers["logs"]>
	calendar?: Answer<typeof MAYA_CALENDAR>
	groupStats?: Answer<Readonly<{ group: ReturnType<typeof fixtureGroups>[number] | null }>>
}>

const DETAIL_ID = USER_DETAIL.profile.userId

const NOT_FOUND = {
	profile: null,
	activity: { sessions: [], events: [], mcpSessions: [], activity: [] },
	issues: { issues: [], attributed: true },
}

const nativeDetailHtml = (
	userId: string,
	search: DetailSearch,
	answers: DetailAnswers,
	pinned: string | null = null,
) => {
	const overview = answers.overview
	return componentHtml(
		UserDetailPageNoDeps,
		userDetailFixtureProps("org_parity", userId, search, pinned),
		userDetailFixtureLayer({
			overview: () =>
				overview === "not-found"
					? Effect.succeed(NOT_FOUND)
					: Effect.map(effectOf(overview), (user) => ({
							profile: user.profile,
							activity: user.activity,
							issues: user.issues,
						})),
			traces: () => effectOf(answers.traces),
			logs: () => effectOf(answers.logs),
			calendar: () => effectOf(answers.calendar),
			groupStats: () => effectOf(answers.groupStats),
		}),
	)
}

const groupOf = (groupId: string | null, pinned: string | null = null) => {
	const [group] = Arr.filter(
		fixtureGroups({
			groups: groupId === null ? [] : [groupId],
			namespaces: pinned === null ? [] : [pinned],
		}),
		(row) => row.groupId === groupId,
	)
	return ok({ group: group ?? null })
}

/** Every read of `user` answered, scoped to `namespace`. */
const loadedUser = (
	user: FixtureUserAnswers,
	groupId: string | null = USER_DETAIL.profile.groupId,
): DetailAnswers => ({
	overview: ok(user),
	traces: ok(user.traces),
	logs: ok(user.logs),
	calendar: ok(MAYA_CALENDAR),
	groupStats: groupOf(groupId),
})

const EMPTY_USER: FixtureUserAnswers = {
	...MAYA_ANSWERS,
	activity: { sessions: [], events: [], mcpSessions: [], activity: [] },
	issues: { issues: [], attributed: true },
	traces: { traces: [], operations: [] },
	logs: { logs: [] },
}

const UNINDEXED_USER: FixtureUserAnswers = {
	...EMPTY_USER,
	profile: {
		...MAYA_ANSWERS.profile,
		requests: null,
		logs: null,
		traces: null,
		issues: null,
		issueHits: null,
		failedRate: null,
		p95Ms: null,
	},
	issues: { issues: [], attributed: false },
}

/** The solo founder's group over the window: only them. */
const SOLO_GROUP_ITEM = {
	groupId: SOLO_DETAIL.profile.groupId,
	groupName: SOLO_DETAIL.profile.groupName,
	users: 1,
	activeToday: 1,
	withErrors: 0,
	withReplay: 1,
	sessions: 28,
	errors: 0,
	requests: 2_600,
	firstSeenMs: SOLO_DETAIL.profile.firstSeenMs,
	lastSeenMs: SOLO_DETAIL.profile.lastSeenMs,
}

const TABS = ["activity", "sessions", "mcp", "errors", "traces", "logs", "events"] as const

/** Each detail state: the user, its search, its answers and its org pin. */
const DETAIL_STATES: ReadonlyArray<readonly [string, string, DetailSearch, DetailAnswers, string | null]> = [
	["detail-loading", DETAIL_ID, {}, {}, null],
	["detail-failed", DETAIL_ID, {}, { overview: failed }, null],
	["detail-not-found", DETAIL_ID, {}, { overview: "not-found" }, null],
	["detail-not-found-scoped", DETAIL_ID, { namespace: "payments" }, { overview: "not-found" }, null],
	...Arr.map(TABS, (tab): readonly [string, string, DetailSearch, DetailAnswers, string | null] => [
		`detail-${tab}`,
		DETAIL_ID,
		{ tab },
		loadedUser(MAYA_ANSWERS),
		null,
	]),
	...Arr.map(TABS, (tab): readonly [string, string, DetailSearch, DetailAnswers, string | null] => [
		`detail-${tab}-empty`,
		DETAIL_ID,
		{ tab },
		loadedUser(EMPTY_USER),
		null,
	]),
	["detail-errors-unattributed", DETAIL_ID, { tab: "errors" }, loadedUser(UNINDEXED_USER), null],
	["detail-traces-unindexed", DETAIL_ID, { tab: "traces" }, loadedUser(UNINDEXED_USER), null],
	["detail-logs-unindexed", DETAIL_ID, { tab: "logs" }, loadedUser(UNINDEXED_USER), null],
	[
		"detail-traces-loading",
		DETAIL_ID,
		{ tab: "traces" },
		{ ...loadedUser(MAYA_ANSWERS), traces: null },
		null,
	],
	["detail-logs-failed", DETAIL_ID, { tab: "logs" }, { ...loadedUser(MAYA_ANSWERS), logs: failed }, null],
	["detail-calendar-loading", DETAIL_ID, {}, { ...loadedUser(MAYA_ANSWERS), calendar: null }, null],
	["detail-calendar-failed", DETAIL_ID, {}, { ...loadedUser(MAYA_ANSWERS), calendar: failed }, null],
	["detail-group-loading", DETAIL_ID, {}, { ...loadedUser(MAYA_ANSWERS), groupStats: null }, null],
	["detail-group-failed", DETAIL_ID, {}, { ...loadedUser(MAYA_ANSWERS), groupStats: failed }, null],
	[
		"detail-namespace",
		DETAIL_ID,
		{ namespace: "payments" },
		loadedUser(fixtureUser(USER_DETAIL, "payments")),
		null,
	],
	["detail-pinned", DETAIL_ID, {}, loadedUser(fixtureUser(USER_DETAIL, "storefront")), "storefront"],
	[
		"detail-solo",
		SOLO_DETAIL.profile.userId,
		{},
		{ ...loadedUser(fixtureUser(SOLO_DETAIL)), groupStats: ok({ group: SOLO_GROUP_ITEM }) },
		null,
	],
	["detail-custom-range", DETAIL_ID, CUSTOM, loadedUser(MAYA_ANSWERS), null],
]

// The empty state's code sample is coloured once the highlighter loads; every render waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("users list parity", () => {
	it.each(LIST_STATES)("draws %s", async (name, search, answers, pinned) => {
		await expect(await nativeListHtml(search, answers, pinned)).toMatchFileSnapshot(
			`__parity__/${name}.html`,
		)
	})
})

describe("user detail parity", () => {
	it.each(DETAIL_STATES)("draws %s", async (name, userId, search, answers, pinned) => {
		await expect(await nativeDetailHtml(userId, search, answers, pinned)).toMatchFileSnapshot(
			`__parity__/${name}.html`,
		)
	})
})
