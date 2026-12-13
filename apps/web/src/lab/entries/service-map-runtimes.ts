// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { deploymentLinks } from "../deployment-links"
import { Component } from "effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { serviceMapPageSpec } from "../../pages/service-map"
import { serviceMapFixtureModel, serviceMapIslandLayers } from "../../pages/service-map/fixtures"
import { ServiceMapPageNoDeps, serviceMapProbe } from "../../pages/service-map/ServiceMapPage"
import { MAP_STATES, type MapAnswers } from "../../pages/service-map/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/service-map-runtimes?item=<state>`: the service map (Effect UI) inside the real shell over
// the fleet topology, in each state its parity test holds. A state with a selection or a panel tab
// is drawn at its fixture Model (a still); the rest are the live page on fixture reads.

const ITEMS = Arr.map(MAP_STATES, ([name]) => name)
const [FIRST = "loaded", ...REST] = ITEMS

const ORG = "org_lab_service_map_runtimes"

const answersOf = (item: string): MapAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(MAP_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		() => ({}),
	)

const isStill = (answers: MapAnswers) =>
	answers.selected !== undefined || answers.isInfrastructureTab === true

export const lab = deploymentLinks(
	nativeShellLab("Service map runtimes", {
		path: "/lab/service-map-runtimes",
		items: [FIRST, ...REST],
		route: AppRoute.ServiceMap({ search: {} }),
		orgId: ORG,
		page: (item) => {
			const answers = answersOf(item)
			const page = isStill(answers)
				? serviceMapProbe(serviceMapFixtureModel(answers, ORG))
				: ServiceMapPageNoDeps
			return defineNativePage(
				"ServiceMap",
				page.pipe(Component.provide(serviceMapIslandLayers(answers))),
				{
					...serviceMapPageSpec,
					props: (_route, envelope) => ({
						search: answers.search ?? {},
						...envelope,
						context: { ...envelope.context, canReadDeployments: item === "loaded" },
					}),
				},
			)
		},
	}),
)
