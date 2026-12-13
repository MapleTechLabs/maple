// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ceil } from "@maple/math"
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr } from "effect"
import { defineNativePage } from "../../island"
import { replaysListPageSpec } from "../../pages/replays"
import { LIST_NOW } from "../../pages/replays/fixture-data"
import { type ReplaysListFixture, replaysListIslandLayers } from "../../pages/replays/fixtures"
import type { Search } from "../../pages/replays/list-search"
import { ReplaysListPageNoDeps } from "../../pages/replays/ReplaysListPage"
import type { ReplaysPage } from "../../queries/replays-list"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"
import { LAB_FACETS, labSessions } from "../replays/fixture"

// `/lab/replays?item=<state>&data=worst`: the `/replays` list (Effect UI) inside the real shell over a
// day of mostly bots, bounces and idle tabs, with an errored bot and a live bounce that must not fold.

const ITEMS = [
	"list",
	"has-more",
	"next-failed",
	"filtered",
	"empty",
	"no-telemetry",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	list: {},
	"has-more": {},
	"next-failed": {},
	filtered: { hasErrors: true, browser: "Firefox" },
	empty: {},
	"no-telemetry": {},
	loading: {},
	failed: {},
} satisfies { readonly [K in Item]: Search }

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/replays/list?limit=50"
				: "The warehouse is down",
		),
	)

/** The day's sessions in two pages: the first ends on a cursor whose page answers or fails. */
const fixtureOf = (item: Item, data: LabData): ReplaysListFixture => {
	const sessions = labSessions(LIST_NOW)
	const half = ceil(Num.divideUnsafe(sessions.length, 2))
	const paged = item === "has-more" || item === "next-failed"
	const first: ReplaysPage = {
		rows: paged ? Arr.take(sessions, half) : sessions,
		hasMore: paged,
		nextCursor: paged ? "lab-cursor-2" : null,
	}
	const rest: ReplaysPage = { rows: Arr.drop(sessions, half), hasMore: false, nextCursor: null }
	const isQuiet = item === "empty" || item === "no-telemetry" || item === "filtered"
	return {
		first:
			item === "loading"
				? "never"
				: item === "failed"
					? { fail: failure(data) }
					: { ok: isQuiet ? { rows: [], hasMore: false, nextCursor: null } : first },
		pages: item === "has-more" ? { "lab-cursor-2": rest } : {},
		facets: item === "loading" ? "never" : { ok: LAB_FACETS },
		presence: item === "no-telemetry" ? "absent" : "present",
	}
}

export const lab = nativeShellLab("Session replays list", {
	path: "/lab/replays",
	items: ITEMS,
	route: AppRoute.Replays({ search: {} }),
	orgId: "org_lab_replays",
	page: (item, data) =>
		defineNativePage(
			"ReplaysList",
			ReplaysListPageNoDeps.pipe(Component.provide(replaysListIslandLayers(fixtureOf(item, data)))),
			{ ...replaysListPageSpec, props: (_route, envelope) => ({ search: SEARCH[item], ...envelope }) },
		),
})
