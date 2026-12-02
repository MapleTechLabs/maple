// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { workloadDetailPageSpec } from "../../native/pages/infra/workload-detail"
import { WorkloadDetailPageNoDeps } from "../../native/pages/infra/workload-detail/WorkloadDetailPage"
import {
	SUMMARY,
	WORKLOAD_DETAIL_STATES,
	WORKLOAD_NAME,
	type WorkloadDetailAnswers,
} from "../../native/pages/infra/workload-detail/fixture-data"
import { workloadDetailIslandLayers } from "../../native/pages/infra/workload-detail/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-k8s-workload?item=<state>&data=worst`: one Kubernetes workload (Effect UI) inside the
// real shell, over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"statefulset",
	"no-namespace",
	"no-cpu-usage",
	"no-data",
	"summary-failed",
	"pods-failed",
	"pods-loading",
	"series-failed",
	"custom-range",
	"loading",
] as const

const WORST_NAME = `${LONG_SERVICE}-checkout-api`

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): WorkloadDetailAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(WORKLOAD_DETAIL_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): WorkloadDetailAnswers => ({}),
	)
	return data === "worst" &&
		answers.summary !== undefined &&
		"ok" in answers.summary &&
		answers.summary.ok !== null
		? {
				...answers,
				search: { ...answers.search, namespace: LONG_SERVICE },
				summary: {
					ok: { ...SUMMARY, workloadName: WORST_NAME, namespace: LONG_SERVICE, podCount: 12_345 },
				},
			}
		: answers
}

export const lab = nativeShellLab("Infra Kubernetes workload", {
	path: "/lab/infra-k8s-workload",
	items: ITEMS,
	route: AppRoute.InfraKubernetesWorkload({ kind: "deployment", workloadName: WORKLOAD_NAME, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraKubernetesWorkload",
			WorkloadDetailPageNoDeps.pipe(Component.provide(workloadDetailIslandLayers(answers))),
			{
				...workloadDetailPageSpec,
				props: (_route, envelope) => ({
					kind: answers.kind ?? "deployment",
					workloadName: data === "worst" ? WORST_NAME : WORKLOAD_NAME,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
