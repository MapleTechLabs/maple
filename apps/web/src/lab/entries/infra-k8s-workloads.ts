// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { workloadsListPageSpec } from "../../native/pages/infra/workloads-list"
import {
	infraSurfacesOf,
	workload,
	WORKLOADS_STATES,
	type WorkloadsAnswers,
} from "../../native/pages/infra/workloads-list/fixture-data"
import { workloadsIslandLayers } from "../../native/pages/infra/workloads-list/fixtures"
import { WorkloadsListPageNoDeps } from "../../native/pages/infra/workloads-list/WorkloadsListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-k8s-workloads?item=<state>&data=worst`: the Kubernetes workloads list (Effect UI)
// inside the real shell, over the states its parity baselines are drawn from; `data=worst` lists
// long names. The presence probe is the shell's own here, except in the probe states.

const ITEMS = [
	"loaded",
	"statefulsets",
	"jobs",
	"scope-saturated",
	"query",
	"filtered",
	"filtered-empty",
	"filtered-none",
	"facets-failed",
	"kind-empty",
	"probe-pending",
	"setup-empty",
	"custom-range",
	"loading",
	"error",
] as const

const WORST = Arr.map([0.99, 0.6, 0.01], (peak, index) =>
	workload(`${LONG_SERVICE}-${index}`, peak, {
		namespace: LONG_SERVICE,
		restarts: 12_345,
		lastTerminatedReason: "ContainerStatusUnknown",
	}),
)

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): WorkloadsAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(WORKLOADS_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): WorkloadsAnswers => ({}),
	)
	return data === "worst" &&
		answers.workloads !== undefined &&
		"ok" in answers.workloads &&
		answers.workloads.ok.length > 0
		? { ...answers, workloads: { ok: WORST } }
		: answers
}

export const lab = nativeShellLab("Infra Kubernetes workloads", {
	path: "/lab/infra-k8s-workloads",
	items: ITEMS,
	route: AppRoute.InfraKubernetesWorkloads({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		const presence = answers.presence
		return defineNativePage(
			"InfraKubernetesWorkloads",
			WorkloadsListPageNoDeps.pipe(Component.provide(workloadsIslandLayers(answers))),
			{
				...workloadsListPageSpec,
				props: (_route, envelope) => ({
					...envelope,
					search: answers.search ?? {},
					context:
						presence === undefined
							? envelope.context
							: {
									...envelope.context,
									infra: { ...infraSurfacesOf(presence), remembered: null },
								},
				}),
			},
		)
	},
})
