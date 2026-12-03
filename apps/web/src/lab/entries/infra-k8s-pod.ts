// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { podDetailPageSpec } from "../../native/pages/infra/pod-detail"
import { PodDetailPageNoDeps } from "../../native/pages/infra/pod-detail/PodDetailPage"
import {
	POD_DETAIL_STATES,
	POD_NAME,
	type PodDetailAnswers,
	SUMMARY,
} from "../../native/pages/infra/pod-detail/fixture-data"
import { podDetailIslandLayers } from "../../native/pages/infra/pod-detail/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_HOST, LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-k8s-pod?item=<state>&data=worst`: one Kubernetes pod (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"no-namespace",
	"quiet-containers",
	"restarts-unreported",
	"restarts-failed",
	"no-data",
	"summary-failed",
	"series-failed",
	"custom-range",
	"loading",
] as const

const WORST_SUMMARY = { ...SUMMARY, podName: `${LONG_SERVICE}-7f9c8d6b5-xk2lp`, nodeName: LONG_HOST }

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): PodDetailAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(POD_DETAIL_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): PodDetailAnswers => ({}),
	)
	return data === "worst" &&
		answers.summary !== undefined &&
		"ok" in answers.summary &&
		answers.summary.ok !== null
		? { ...answers, summary: { ok: WORST_SUMMARY } }
		: answers
}

export const lab = nativeShellLab("Infra Kubernetes pod", {
	path: "/lab/infra-k8s-pod",
	items: ITEMS,
	route: AppRoute.InfraKubernetesPod({ podName: POD_NAME, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraKubernetesPod",
			PodDetailPageNoDeps.pipe(Component.provide(podDetailIslandLayers(answers))),
			{
				...podDetailPageSpec,
				props: (_route, envelope) => ({
					podName: data === "worst" ? WORST_SUMMARY.podName : POD_NAME,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
