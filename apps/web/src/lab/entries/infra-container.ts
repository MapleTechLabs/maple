// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { containerDetailPageSpec } from "../../native/pages/infra/container-detail"
import { ContainerDetailPageNoDeps } from "../../native/pages/infra/container-detail/ContainerDetailPage"
import {
	CONTAINER_DETAIL_STATES,
	CONTAINER_NAME,
	type ContainerDetailAnswers,
	SUMMARY,
} from "../../native/pages/infra/container-detail/fixture-data"
import { containerDetailIslandLayers } from "../../native/pages/infra/container-detail/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_HOST, LONG_IMAGE, LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-container?item=<state>&data=worst`: one container (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"host-scoped",
	"no-data",
	"no-data-custom-range",
	"series-failed",
	"series-loading",
	"loading",
	"error",
] as const

const WORST = { ...SUMMARY, containerName: LONG_SERVICE, hostName: LONG_HOST, imageName: LONG_IMAGE }

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): ContainerDetailAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(CONTAINER_DETAIL_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): ContainerDetailAnswers => ({}),
	)
	return data === "worst" &&
		answers.summary !== undefined &&
		"ok" in answers.summary &&
		answers.summary.ok !== null
		? { ...answers, summary: { ok: WORST } }
		: answers
}

export const lab = nativeShellLab("Infra container", {
	path: "/lab/infra-container",
	items: ITEMS,
	route: AppRoute.InfraContainer({ containerName: CONTAINER_NAME, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraContainer",
			ContainerDetailPageNoDeps.pipe(Component.provide(containerDetailIslandLayers(answers))),
			{
				...containerDetailPageSpec,
				props: (_route, envelope) => ({
					containerName: data === "worst" ? LONG_SERVICE : CONTAINER_NAME,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
