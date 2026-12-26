import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Number as Num, Option, String as Str } from "effect"
import { defineNativePage } from "../../island"
import { userDetailPageSpec } from "../../pages/users"
import type { Search } from "../../pages/users/detail-search"
import {
	fixtureGroups,
	fixtureUser,
	type FixtureUserAnswers,
	MAYA_CALENDAR,
} from "../../pages/users/fixture-api"
import { SOLO_DETAIL, USER_DETAIL } from "../../pages/users/fixture-week"
import {
	pending,
	userAnswers,
	type UserDetailAnswers,
	userDetailIslandLayers,
} from "../../pages/users/fixtures"
import { UserDetailPageNoDeps } from "../../pages/users/UserDetailPage"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/user?item=<state>&data=worst`: one user's page (Effect UI) inside the real shell, one tab
// or state at a time, over the fixture week's Maya, or the solo founder with their group of one.

const WEEK_MS = Num.multiply(7, 86_400_000)

const ITEMS = [
	"activity",
	"sessions",
	"mcp",
	"errors",
	"traces",
	"logs",
	"events",
	"namespace",
	"solo",
	"unindexed",
	"not-found",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

/** The tab each state opens on; the rest open on Activity. */
const TAB = new Map<Item, NonNullable<Search["tab"]>>([
	["sessions", "sessions"],
	["mcp", "mcp"],
	["errors", "errors"],
	["traces", "traces"],
	["logs", "logs"],
	["events", "events"],
	["unindexed", "traces"],
])

const searchOf = (item: Item): Search => {
	return { tab: TAB.get(item), namespace: item === "namespace" ? "payments" : undefined }
}

const userOf = (item: Item): FixtureUserAnswers => {
	if (item === "solo") return fixtureUser(SOLO_DETAIL)
	const maya = fixtureUser(USER_DETAIL, item === "namespace" ? "payments" : null)
	return item === "unindexed"
		? {
				...maya,
				profile: {
					...maya.profile,
					requests: null,
					logs: null,
					traces: null,
					issues: null,
					issueHits: null,
				},
				traces: { traces: [], operations: [], hasMore: false },
			}
		: maya
}

const LONG_PATH = `/api/v2/organizations/org_2f9c1e/projects/${Str.repeat(4)("very-long-segment-")}/exports`
const LONG_TEXT = Str.repeat(8)("the upstream answered with a body nobody expected, ")

/** The tables' rows at their longest: paths, names, hosts, properties, messages and services. */
const longest = (user: FixtureUserAnswers): FixtureUserAnswers => ({
	...user,
	activity: {
		...user.activity,
		sessions: Arr.map(user.activity.sessions, (session) => ({
			...session,
			entryPath: LONG_PATH,
			durationMs: 359_999_000,
			pages: 12_480,
			clicks: 98_214,
			errors: 1_204,
		})),
		events: Arr.map(user.activity.events, (event) => ({
			...event,
			name: `workspace_${Str.repeat(3)("subscription_")}changed`,
			service: "customer-notifications-dispatcher-worker",
			pagePath: LONG_PATH,
			properties: Arr.makeBy(12, (index) => ({ key: `property_${index}`, value: LONG_TEXT })),
		})),
	},
	traces: {
		...user.traces,
		traces: Arr.map(user.traces.traces, (trace) => ({
			...trace,
			service: "customer-notifications-dispatcher-worker",
			durationMs: 3_599_000,
			attributes: { ...trace.attributes, "http.route": LONG_PATH },
		})),
		operations: Arr.map(user.traces.operations, (operation) => ({
			...operation,
			service: "customer-notifications-dispatcher-worker",
			route: operation.route === "" ? "" : LONG_PATH,
			requests: 12_480_214,
		})),
	},
	logs: {
		...user.logs,
		logs: Arr.map(user.logs.logs, (log) => ({
			...log,
			body: LONG_TEXT,
			service: "customer-notifications-dispatcher-worker",
		})),
	},
})

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/users/overview"
				: "The warehouse is down",
		),
	)

const answersOf = (item: Item, data: LabData): UserDetailAnswers => {
	const user = data === "worst" ? longest(userOf(item)) : userOf(item)
	const answers = userAnswers(user)
	const solo = item === "solo"
	return {
		...answers,
		overview:
			item === "loading"
				? pending()
				: item === "failed"
					? () => Effect.fail(failure(data))
					: item === "not-found"
						? () =>
								Effect.succeed({
									profile: null,
									activity: { sessions: [], events: [], mcpSessions: [], activity: [] },
									issues: { issues: [], attributed: true },
								})
						: answers.overview,
		// A first page with more behind it, and an older page that ends the list.
		sessions: (_args, cursor) =>
			Effect.succeed({
				sessions: Option.isNone(cursor)
					? user.activity.sessions
					: Arr.map(user.activity.sessions, (session) => ({
							...session,
							sessionId: `${session.sessionId}-older`,
							startedMs: Num.subtract(session.startedMs, WEEK_MS),
						})),
				hasMore: Option.isNone(cursor),
			}),
		events: (_args, cursor) =>
			Effect.succeed({
				events: Option.isNone(cursor)
					? user.activity.events
					: Arr.map(user.activity.events, (event) => ({
							...event,
							atMs: Num.subtract(event.atMs, WEEK_MS),
						})),
				hasMore: Option.isNone(cursor),
			}),
		calendar: () => Effect.succeed(MAYA_CALENDAR),
		groupStats: ({ groupId }) =>
			Effect.succeed({
				group: solo
					? {
							groupId,
							groupName: user.profile.groupName,
							users: 1,
							activeToday: 1,
							withErrors: 0,
							withReplay: 1,
							sessions: user.profile.sessions,
							errors: 0,
							requests: 2_600,
							firstSeenMs: user.profile.firstSeenMs,
							lastSeenMs: user.profile.lastSeenMs,
						}
					: (fixtureGroups({ groups: [groupId] })[0] ?? null),
			}),
	}
}

export const lab = nativeShellLab("User", {
	path: "/lab/user",
	items: ITEMS,
	route: AppRoute.UserDetail({ userId: USER_DETAIL.profile.userId, search: {} }),
	orgId: "org_lab_users",
	page: (item, data) =>
		defineNativePage(
			"UserDetail",
			UserDetailPageNoDeps.pipe(Component.provide(userDetailIslandLayers(answersOf(item, data)))),
			{
				...userDetailPageSpec,
				props: (_route, envelope) => ({
					userId: item === "solo" ? SOLO_DETAIL.profile.userId : USER_DETAIL.profile.userId,
					search: searchOf(item),
					...envelope,
				}),
			},
		),
})
