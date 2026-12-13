// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Number as Num, Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { planetscaleDatabasePageSpec } from "../../pages/infra-integrations/planetscale-db"
import {
	branchStat,
	DATABASE_STATES,
	type DatabaseAnswers,
	DB,
} from "../../pages/infra-integrations/planetscale-db/fixture-data"
import { databaseIslandLayers } from "../../pages/infra-integrations/planetscale-db/fixtures"
import { PlanetscaleDatabasePageNoDeps } from "../../pages/infra-integrations/planetscale-db/PlanetscaleDatabasePage"
import { database, inventory } from "../../pages/infra-integrations/planetscale-list/fixture-data"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/infra-planetscale-database?item=<state>&data=worst`: one PlanetScale database (Effect UI)
// inside the real shell, over the states its parity baselines are drawn from; `data=worst` gives it
// a dozen branches with long names.

const ITEMS = [
	"loaded",
	"one-branch",
	"two-branches",
	"filtered",
	"unknown-branch",
	"no-data-branch",
	"never-collected",
	"revoked",
	"metrics-failing",
	"reads-failed",
	"insights-unavailable",
	"quiet",
	"unknown-database",
	"custom-range",
	"charts-loading",
	"reads-loading",
	"not-connected",
	"loading",
] as const

const BRANCHES = Arr.makeBy(12, (index) =>
	index === 0 ? "main" : `feature-${index}-a-branch-name-that-keeps-going-and-going`,
)

const WORST: DatabaseAnswers = {
	databases: { ok: inventory([database(DB, "postgresql", "ap-southeast-2", "ready", BRANCHES)]) },
	branchStats: {
		ok: Arr.map(BRANCHES, (branch, index) =>
			branchStat(
				branch,
				Num.subtract(120, Num.multiply(index, 9)),
				Num.sum(50, Num.multiply(index, 4)),
			),
		),
	},
}

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): DatabaseAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(DATABASE_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): DatabaseAnswers => ({}),
	)
	return data === "worst" && answers.databases !== undefined && "ok" in answers.databases
		? { ...answers, ...WORST }
		: answers
}

export const lab = nativeShellLab("Infra PlanetScale database", {
	path: "/lab/infra-planetscale-database",
	items: ITEMS,
	route: AppRoute.InfraPlanetscaleDatabase({ dbName: DB, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraPlanetscaleDatabase",
			PlanetscaleDatabasePageNoDeps.pipe(Component.provide(databaseIslandLayers(answers))),
			{
				...planetscaleDatabasePageSpec,
				props: (_route, envelope) => ({
					dbName: answers.dbName ?? DB,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
