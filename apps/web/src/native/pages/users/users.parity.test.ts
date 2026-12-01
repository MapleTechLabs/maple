// Baselines: the Foldkit users pages' HTML per state, written while they still render.
import { OrgId } from "@maple/domain"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Result, Schema } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message as ListMessage } from "../../../page/users/list/message"
import type { Model as ListModel, Search as ListSearch } from "../../../page/users/list/model"
import { init as listInit, update as listUpdate } from "../../../page/users/list/update"
import { view as listView } from "../../../page/users/list/view"
import { Message as DetailMessage } from "../../../page/users/detail/message"
import type { Model as DetailModel, Search as DetailSearch } from "../../../page/users/detail/model"
import { init as detailInit, update as detailUpdate } from "../../../page/users/detail/update"
import { view as detailView } from "../../../page/users/detail/view"
import { resolveUsersWindow } from "../../../page/users/window"
import {
	fixtureFacets,
	fixtureGroups,
	fixtureUser,
	fixtureUsers,
	type FixtureUserAnswers,
	MAYA_ANSWERS,
	MAYA_CALENDAR,
} from "./fixture-api"
import { SOLO_DETAIL, USER_DETAIL, USERS_NOW, USERS_TIME_ZONE } from "./fixture-week"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

const contextOf = (pinnedNamespace: string | null = null): PageContext => ({
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace,
	timeZone: USERS_TIME_ZONE,
})

const windowOf = (search: { startTime?: string; endTime?: string; timePreset?: string }) =>
	resolveUsersWindow(
		{
			startTime: search.startTime,
			endTime: search.endTime,
			preset: search.timePreset ?? "1w",
			snap: true,
			timeZone: USERS_TIME_ZONE,
		},
		USERS_NOW,
	)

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
}>

/** The list page entered on `search`, its window resolved and each read answered as given. */
const listModel = (search: ListSearch, answers: ListAnswers, pinned: string | null = null): ListModel => {
	const context = contextOf(pinned)
	const step = (model: ListModel, message: ListMessage) => listUpdate(model, message, context).model
	const resolved = step(
		listInit({ search }, context).model,
		ListMessage.CompletedResolveWindow({ window: windowOf(search), nowMs: USERS_NOW, mode: "Load" }),
	)
	const users = answers.users ?? null
	const groups = answers.groups ?? null
	const facets = answers.facets ?? null
	const presence = answers.presence ?? null
	return Arr.reduce(
		[
			...(users === null || resolved.list.key === null
				? []
				: [
						ListMessage.CompletedFetchUsers({
							key: resolved.list.key,
							result: Result.map(users, (rows) => ({ users: rows })),
						}),
					]),
			...(groups === null || resolved.groups.key === null
				? []
				: [ListMessage.CompletedFetchGroups({ key: resolved.groups.key, result: groups })]),
			...(facets === null || resolved.facets.key === null
				? []
				: [ListMessage.CompletedFetchFacets({ key: resolved.facets.key, result: facets })]),
			...(presence === null
				? []
				: [ListMessage.CompletedLoadSignalPresence({ result: Result.succeed(presence) })]),
		],
		resolved,
		step,
	)
}

const listHtml = (search: ListSearch, answers: ListAnswers, pinned: string | null = null) =>
	foldkitHtml<ListMessage>((h) =>
		listView(listModel(search, answers, pinned), { context: contextOf(pinned) }, h),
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

/** Each list state: its search, its answers and its org pin. */
const LIST_STATES: ReadonlyArray<readonly [string, ListSearch, ListAnswers, string | null]> = [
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

const detailModel = (
	userId: string,
	search: DetailSearch,
	answers: DetailAnswers,
	pinned: string | null,
): DetailModel => {
	const context = contextOf(pinned)
	const step = (model: DetailModel, message: DetailMessage) => detailUpdate(model, message, context).model
	const resolved = step(
		detailInit({ userId, search }, context).model,
		DetailMessage.CompletedResolveWindow({ window: windowOf(search), nowMs: USERS_NOW, mode: "Load" }),
	)
	const overview = answers.overview ?? null
	const overviewStep =
		overview === null || resolved.profile.key === null
			? resolved
			: step(
					resolved,
					DetailMessage.CompletedFetchOverview({
						key: resolved.profile.key,
						result:
							overview === "not-found"
								? Result.succeed({
										profile: { profile: null },
										activity: { sessions: [], events: [], mcpSessions: [], activity: [] },
										issues: { issues: [], attributed: true },
									})
								: Result.map(overview, (user) => ({
										profile: { profile: user.profile },
										activity: user.activity,
										issues: user.issues,
									})),
					}),
				)
	const traces = answers.traces ?? null
	const logs = answers.logs ?? null
	const calendar = answers.calendar ?? null
	const groupStats = answers.groupStats ?? null
	return Arr.reduce(
		[
			...(traces === null || overviewStep.traces.key === null
				? []
				: [DetailMessage.CompletedFetchTraces({ key: overviewStep.traces.key, result: traces })]),
			...(logs === null || overviewStep.logs.key === null
				? []
				: [DetailMessage.CompletedFetchLogs({ key: overviewStep.logs.key, result: logs })]),
			...(calendar === null || overviewStep.calendar.key === null
				? []
				: [
						DetailMessage.CompletedFetchCalendar({
							key: overviewStep.calendar.key,
							result: calendar,
						}),
					]),
			...(groupStats === null || overviewStep.groupStats.key === null
				? []
				: [
						DetailMessage.CompletedFetchGroupStats({
							key: overviewStep.groupStats.key,
							result: groupStats,
						}),
					]),
		],
		overviewStep,
		step,
	)
}

const detailHtml = (
	userId: string,
	search: DetailSearch,
	answers: DetailAnswers,
	pinned: string | null = null,
) =>
	foldkitHtml<DetailMessage>((h) =>
		detailView(detailModel(userId, search, answers, pinned), { context: contextOf(pinned) }, h),
	)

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
		await expect(await listHtml(search, answers, pinned)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})

describe("user detail parity", () => {
	it.each(DETAIL_STATES)("draws %s", async (name, userId, search, answers, pinned) => {
		await expect(await detailHtml(userId, search, answers, pinned)).toMatchFileSnapshot(
			`__parity__/${name}.html`,
		)
	})
})
