// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { usersListPageSpec } from "../../native/pages/users"
import {
	DEMO_SCALE,
	fixtureActivity,
	fixtureLifecycle,
	fixtureNoActivity,
	fixtureRetention,
	fixtureScopes,
	WORST_SCALE,
} from "../../native/pages/users/fixture-analytics"
import { fixtureFacets, fixtureGroups, fixtureUsers } from "../../native/pages/users/fixture-api"
import { pending, type UsersListAnswers, usersListIslandLayers } from "../../native/pages/users/fixtures"
import type { Search } from "../../native/pages/users/list-search"
import { UsersListPageNoDeps } from "../../native/pages/users/UsersListPage"
import { Component } from "effect/ui"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/users?item=<state>&data=worst`: the users directory (Effect UI) inside the real shell, one
// state at a time, over a fixture week. The reads filter the week by what the page asks for.

const ITEMS = [
	"list",
	"groups",
	"one-group",
	"filtered",
	"filtered-empty",
	"empty",
	"no-telemetry",
	"loading",
	"failed",
	"analytics",
	"analytics-daily",
	"analytics-weekly",
	"analytics-scoped",
	"analytics-monthly",
	"analytics-week",
	"analytics-empty",
	"analytics-loading",
	"analytics-failed",
] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	list: {},
	groups: { groupBy: "group" },
	"one-group": { groups: ["grp_northwind"] },
	filtered: { hasErrors: true, namespaces: ["storefront"] },
	"filtered-empty": { q: "nobody-by-this-name" },
	empty: {},
	"no-telemetry": {},
	loading: {},
	failed: {},
	analytics: { view: "analytics" },
	"analytics-daily": { view: "analytics", retention: "day", timePreset: "30d" },
	"analytics-weekly": { view: "analytics", lifecycle: "week", timePreset: "6mo" },
	"analytics-scoped": { view: "analytics", namespaces: ["payments"], services: ["checkout-api"] },
	"analytics-monthly": { view: "analytics", retention: "month", lifecycle: "month", timePreset: "12mo" },
	// A window too short for a weekly cohort to have come back in.
	"analytics-week": { view: "analytics", timePreset: "1w" },
	"analytics-empty": { view: "analytics" },
	"analytics-loading": { view: "analytics" },
	"analytics-failed": { view: "analytics" },
} satisfies { readonly [K in Item]: Search }

const present = { status: "present", lastSeenMs: Date.UTC(2026, 10, 4, 12) } as const
const absent = { status: "absent", lastSeenMs: null } as const

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/users/list?limit=200"
				: "The warehouse is down",
		),
	)

/** The week as the warehouse would answer each read, or the state's stand-in. */
const answersOf = (item: Item, data: LabData): UsersListAnswers => {
	const isQuiet = item === "empty" || item === "no-telemetry"
	const scale = data === "worst" ? WORST_SCALE : DEMO_SCALE
	return {
		activity:
			item === "analytics-loading"
				? pending()
				: item === "analytics-failed"
					? () => Effect.fail(failure(data))
					: (args) =>
							Effect.succeed(
								item === "analytics-empty"
									? fixtureNoActivity(args)
									: fixtureActivity(args, scale),
							),
		retention:
			item === "analytics-loading"
				? pending()
				: item === "analytics-failed"
					? () => Effect.fail(failure(data))
					: (args) => Effect.succeed(fixtureRetention(args, args.interval, scale)),
		scopes:
			item === "analytics-loading"
				? pending()
				: item === "analytics-failed"
					? () => Effect.fail(failure(data))
					: (args) => Effect.succeed(fixtureScopes(args, scale)),
		lifecycle:
			item === "analytics-loading"
				? pending()
				: item === "analytics-failed"
					? () => Effect.fail(failure(data))
					: (args) => Effect.succeed(fixtureLifecycle(args, args.interval, scale)),
		users:
			item === "loading"
				? pending()
				: item === "failed"
					? () => Effect.fail(failure(data))
					: (args) => Effect.succeed({ users: isQuiet ? [] : fixtureUsers(args) }),
		groups:
			item === "loading"
				? pending()
				: (args) => Effect.succeed({ groups: fixtureGroups(args), truncated: false }),
		facets:
			item === "loading" ? pending() : ({ namespaces }) => Effect.succeed(fixtureFacets(namespaces)),
		presence: () =>
			Effect.succeed(
				item === "no-telemetry"
					? { traces: absent, sessions: absent, product_events: absent }
					: { traces: present, sessions: present, product_events: present },
			),
	}
}

export const lab = nativeShellLab("Users", {
	path: "/lab/users",
	items: ITEMS,
	// The state's search is the route's, so a filter, a tab or an interval picked on the page takes effect.
	route: (item) => AppRoute.Users({ search: SEARCH[item] }),
	orgId: "org_lab_users",
	page: (item, data) =>
		defineNativePage(
			"UsersList",
			UsersListPageNoDeps.pipe(Component.provide(usersListIslandLayers(answersOf(item, data)))),
			usersListPageSpec,
		),
})
