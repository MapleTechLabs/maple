// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { planetscaleListPageSpec } from "../../native/pages/infra-integrations/planetscale-list"
import {
	database,
	inventory,
	PLANETSCALE_STATES,
	type PlanetscaleAnswers,
	stat,
} from "../../native/pages/infra-integrations/planetscale-list/fixture-data"
import { planetscaleIslandLayers } from "../../native/pages/infra-integrations/planetscale-list/fixtures"
import { PlanetscaleListPageNoDeps } from "../../native/pages/infra-integrations/planetscale-list/PlanetscaleListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/planetscale?item=<state>&data=worst`: the PlanetScale list (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from; `data=worst` gives the databases long names.

const ITEMS = [
	"loaded",
	"stats-loading",
	"stats-error",
	"never-collected",
	"revoked",
	"metrics-failing",
	"inventory-stale",
	"inventory-failing",
	"custom-range",
	"no-databases",
	"not-connected",
	"inventory-loading",
	"inventory-error",
	"loading",
	"status-error",
] as const

const LONG = "payments-reconciliation-ledger-with-an-unreasonably-long-database-name"

const WORST: PlanetscaleAnswers = {
	databases: {
		ok: inventory([
			database(LONG, "postgresql", "ap-southeast-2-long-region", "maintenance", [
				"main",
				"dev",
				"pr-1234",
			]),
			database("db", "mysql", "us-east"),
		]),
	},
	stats: { ok: [stat(LONG, 123_456.789, 99, 100, 99.9, 3_600), stat("db", 0, 0, 0, 0, 0)] },
}

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): PlanetscaleAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(PLANETSCALE_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): PlanetscaleAnswers => ({}),
	)
	return data === "worst" && answers.databases !== undefined && "ok" in answers.databases
		? { ...answers, ...WORST }
		: answers
}

export const lab = nativeShellLab("PlanetScale", {
	path: "/lab/planetscale",
	items: ITEMS,
	route: AppRoute.InfraPlanetscale({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraPlanetscale",
			PlanetscaleListPageNoDeps.pipe(Component.provide(planetscaleIslandLayers(answers))),
			{
				...planetscaleListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
