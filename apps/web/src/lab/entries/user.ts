// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { userDetailPageSpec } from "../../native/pages/users"
import type { Search } from "../../native/pages/users/detail-search"
import {
	fixtureGroups,
	fixtureUser,
	type FixtureUserAnswers,
	MAYA_CALENDAR,
} from "../../native/pages/users/fixture-api"
import { SOLO_DETAIL, USER_DETAIL } from "../../native/pages/users/fixture-week"
import {
	pending,
	userAnswers,
	type UserDetailAnswers,
	userDetailIslandLayers,
} from "../../native/pages/users/fixtures"
import { UserDetailPageNoDeps } from "../../native/pages/users/UserDetailPage"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/user?item=<state>&data=worst`: one user's page (Effect UI) inside the real shell, one tab
// or state at a time, over the fixture week's Maya, or the solo founder with their group of one.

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
				traces: { traces: [], operations: [] },
			}
		: maya
}

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/users/overview"
				: "The warehouse is down",
		),
	)

const answersOf = (item: Item, data: LabData): UserDetailAnswers => {
	const user = userOf(item)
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
