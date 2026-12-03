// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { railwayListPageSpec } from "../../native/pages/infra-integrations/railway-list"
import {
	RAILWAY_STATES,
	type RailwayAnswers,
	service,
} from "../../native/pages/infra-integrations/railway-list/fixture-data"
import { railwayIslandLayers } from "../../native/pages/infra-integrations/railway-list/fixtures"
import { RailwayListPageNoDeps } from "../../native/pages/infra-integrations/railway-list/RailwayListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/infra-railway?item=<state>&data=worst`: the Railway list (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from; `data=worst` lists long names.

const ITEMS = [
	"loaded",
	"query",
	"filtered-empty",
	"custom-range",
	"auth-failed",
	"sync-failing",
	"pending-and-unknown",
	"uniform-limits",
	"empty",
	"syncing-empty",
	"not-connected",
	"services-loading",
	"services-error",
	"loading",
	"status-error",
] as const

const LONG = "payments-reconciliation-worker-with-an-unreasonably-long-service-name"

const WORST = [
	service(LONG, 7.4e9, { cpuAvg: 31.2, cpuMax: 63.9, cpuLimit: 64, memoryLimit: 8e9, replicas: 128 }),
	service("x", 1, {
		projectName: "a-project-name-that-keeps-going-and-going",
		environmentName: "pr-12345",
	}),
	service("api", 6.2e8, { cpuLimit: 4, memoryLimit: 4e9 }),
]

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): RailwayAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(RAILWAY_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): RailwayAnswers => ({}),
	)
	return data === "worst" && answers.services !== undefined && "ok" in answers.services
		? { ...answers, services: { ok: WORST } }
		: answers
}

export const lab = nativeShellLab("Infra Railway", {
	path: "/lab/infra-railway",
	items: ITEMS,
	route: AppRoute.InfraRailway({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraRailway",
			RailwayListPageNoDeps.pipe(Component.provide(railwayIslandLayers(answers))),
			{
				...railwayListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
