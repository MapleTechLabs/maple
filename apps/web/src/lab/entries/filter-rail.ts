// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { defineNativePage } from "../../island"
import { replaysListPageSpec } from "../../pages/replays"
import { LIST_NOW } from "../../pages/replays/fixture-data"
import { replaysListIslandLayers } from "../../pages/replays/fixtures"
import { ReplaysListPageNoDeps } from "../../pages/replays/ReplaysListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LAB_FACETS, labSessions } from "../replays/fixture"

// `/lab/filter-rail`: the `/replays` page (Effect UI) over a day of facets, to judge the rail's
// list, range and identity sections' density; `?item=filtered` with sections ticked.

const ITEMS = ["rail", "filtered"] as const

export const lab = nativeShellLab("Filter rail", {
	path: "/lab/filter-rail",
	items: ITEMS,
	route: AppRoute.Replays({ search: {} }),
	orgId: "org_lab",
	page: (item) =>
		defineNativePage(
			"ReplaysList",
			ReplaysListPageNoDeps.pipe(
				Component.provide(
					replaysListIslandLayers({
						first: { ok: { rows: labSessions(LIST_NOW), hasMore: false, nextCursor: null } },
						facets: { ok: LAB_FACETS },
					}),
				),
			),
			{
				...replaysListPageSpec,
				props: (_route, envelope) => ({
					search:
						item === "filtered"
							? { browser: "Safari", tags: ["engaged"], durationMin: 10, user: "ada" }
							: {},
					...envelope,
				}),
			},
		),
})
