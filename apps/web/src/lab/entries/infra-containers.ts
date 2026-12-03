// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { containersListPageSpec } from "../../native/pages/infra/containers-list"
import { ContainersListPageNoDeps } from "../../native/pages/infra/containers-list/ContainersListPage"
import {
	container,
	CONTAINERS_STATES,
	type ContainersAnswers,
} from "../../native/pages/infra/containers-list/fixture-data"
import { containersIslandLayers } from "../../native/pages/infra/containers-list/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_HOST, LONG_IMAGE, LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-containers?item=<state>&data=worst`: the containers list (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from; `data=worst` lists long names.

const ITEMS = [
	"loaded",
	"filtered",
	"query",
	"first-of-many",
	"filtered-empty",
	"scope-empty",
	"summary-failed",
	"facets-failed",
	"custom-range",
	"setup-empty",
	"loading",
	"error",
] as const

const WORST = Arr.map([0.99, 0.6, 0.01], (saturation, index) =>
	container(`${LONG_SERVICE}-${index}`, saturation, {
		hostName: LONG_HOST,
		imageName: LONG_IMAGE,
		composeProject: LONG_SERVICE,
	}),
)

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): ContainersAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(CONTAINERS_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): ContainersAnswers => ({}),
	)
	return data === "worst" &&
		answers.containers !== undefined &&
		"ok" in answers.containers &&
		answers.containers.ok.data.length > 0
		? { ...answers, containers: { ok: { data: WORST, totalCount: 12_345 } } }
		: answers
}

export const lab = nativeShellLab("Infra containers", {
	path: "/lab/infra-containers",
	items: ITEMS,
	route: AppRoute.InfraContainers({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraContainers",
			ContainersListPageNoDeps.pipe(Component.provide(containersIslandLayers(answers))),
			{
				...containersListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
