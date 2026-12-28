import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../island"
import { usersListPageSpec } from "../../pages/users"
import {
	DEMO_SCALE,
	fixtureActivity,
	fixtureLifecycle,
	fixtureNoActivity,
	fixtureRetention,
	fixtureScopes,
	WORST_SCALE,
} from "../../pages/users/fixture-analytics"
import { fixtureFacets, fixtureGroups, fixtureUsers } from "../../pages/users/fixture-api"
import { pending, type UsersListAnswers, usersListIslandLayers } from "../../pages/users/fixtures"
import type { Search } from "../../pages/users/list-search"
import { UsersListPageNoDeps } from "../../pages/users/UsersListPage"
import { Component } from "effect/ui"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/users?item=<state>&data=worst`: the users page (Effect UI) inside the real shell, one
// state at a time, over a fixture week. The reads filter the week by what the page asks for.

const ITEMS = [
	"overview",
	"overview-weekly",
	"overview-monthly",
	"overview-scoped",
	"overview-week",
	"overview-empty",
	"overview-replay-only",
	"overview-loading",
	"overview-failed",
	"list",
	"groups",
	"one-group",
	"filtered",
	"filtered-empty",
	"empty",
	"no-telemetry",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	list: { view: "people" },
	groups: { view: "groups" },
	"one-group": { view: "people", groups: ["grp_northwind"] },
	filtered: { view: "people", hasErrors: true, namespaces: ["storefront"] },
	"filtered-empty": { view: "people", q: "nobody-by-this-name" },
	empty: { view: "people" },
	"no-telemetry": { view: "people" },
	loading: { view: "people" },
	failed: { view: "people" },
	overview: {},
	"overview-weekly": { interval: "week" },
	"overview-scoped": { namespaces: ["payments"], services: ["checkout-api"] },
	"overview-monthly": { interval: "month", timePreset: "12mo" },
	// A window too short for a weekly cohort to have come back in.
	"overview-week": { interval: "week", timePreset: "1w" },
	"overview-empty": {},
	// Everyone here was seen in a session replay alone, which the overview does not count.
	"overview-replay-only": {},
	"overview-loading": {},
	"overview-failed": {},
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
			item === "overview-loading"
				? pending()
				: item === "overview-failed"
					? () => Effect.fail(failure(data))
					: (args) =>
							Effect.succeed(
								item === "overview-empty" || item === "overview-replay-only"
									? fixtureNoActivity(args)
									: fixtureActivity(args, scale),
							),
		retention:
			item === "overview-loading"
				? pending()
				: item === "overview-failed"
					? () => Effect.fail(failure(data))
					: (args) => Effect.succeed(fixtureRetention(args, args.interval, scale)),
		scopes:
			item === "overview-loading"
				? pending()
				: item === "overview-failed"
					? () => Effect.fail(failure(data))
					: (args) => Effect.succeed(fixtureScopes(args, scale)),
		lifecycle:
			item === "overview-loading"
				? pending()
				: item === "overview-failed"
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
			item === "loading"
				? pending()
				: ({ namespaces }) =>
						Effect.succeed({
							...fixtureFacets(namespaces),
							...(item === "overview-empty" ? { identified: 0 } : undefined),
						}),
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
