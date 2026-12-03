// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { railwayServicePageSpec } from "../../native/pages/infra-integrations/railway-service"
import {
	SERVICE,
	SERVICE_ID,
	SERVICE_STATES,
	type ServiceAnswers,
} from "../../native/pages/infra-integrations/railway-service/fixture-data"
import { serviceIslandLayers } from "../../native/pages/infra-integrations/railway-service/fixtures"
import { RailwayServicePageNoDeps } from "../../native/pages/infra-integrations/railway-service/RailwayServicePage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/infra-railway-service?item=<state>&data=worst`: one Railway service (Effect UI) inside the
// real shell, over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"untraced",
	"traced-loading",
	"no-row",
	"no-limits",
	"unnamed",
	"series-empty",
	"series-failed",
	"custom-range",
	"charts-loading",
	"loading",
] as const

const WORST = {
	...SERVICE,
	serviceName: "payments-reconciliation-worker-with-an-unreasonably-long-service-name",
	projectName: "a-project-name-that-keeps-going-and-going-and-going",
	environmentName: "pr-12345-preview-environment-with-a-long-name",
	cpuAvg: 63.2,
	memoryAvg: 7.9e9,
	memoryMax: 8e9,
	replicas: 128,
}

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): ServiceAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(SERVICE_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): ServiceAnswers => ({}),
	)
	return data === "worst" && answers.services !== undefined && "ok" in answers.services
		? { ...answers, services: { ok: [WORST] } }
		: answers
}

export const lab = nativeShellLab("Infra Railway service", {
	path: "/lab/infra-railway-service",
	items: ITEMS,
	route: AppRoute.InfraRailwayService({ serviceId: SERVICE_ID, search: { environmentId: "env_prod" } }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraRailwayService",
			RailwayServicePageNoDeps.pipe(Component.provide(serviceIslandLayers(answers))),
			{
				...railwayServicePageSpec,
				props: (_route, envelope) => ({
					serviceId: SERVICE_ID,
					search: answers.search ?? { environmentId: "env_prod" },
					...envelope,
				}),
			},
		)
	},
})
