// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { podsListPageSpec } from "../../native/pages/infra/pods-list"
import { pod } from "../../native/pages/infra/kit/k8s-fixture-data"
import { PODS_STATES, type PodsAnswers } from "../../native/pages/infra/pods-list/fixture-data"
import { podsIslandLayers } from "../../native/pages/infra/pods-list/fixtures"
import { PodsListPageNoDeps } from "../../native/pages/infra/pods-list/PodsListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_HOST, LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-k8s-pods?item=<state>&data=worst`: the Kubernetes pods list (Effect UI) inside the
// real shell, over the states its parity baselines are drawn from; `data=worst` lists long names.

const ITEMS = [
	"loaded",
	"peek-open",
	"peek-failed",
	"first-of-many",
	"filtered",
	"query",
	"scope-ended",
	"scope-empty",
	"filtered-empty",
	"nothing-running",
	"summary-failed",
	"facets-failed",
	"custom-range",
	"setup-empty",
	"loading",
	"error",
] as const

const WORST = Arr.map([0.99, 0.6, 0.01], (saturation, index) =>
	pod(`${LONG_SERVICE}-7f9c8d6b5-${index}`, saturation, {
		namespace: LONG_SERVICE,
		deploymentName: LONG_SERVICE,
		nodeName: LONG_HOST,
	}),
)

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): PodsAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(PODS_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): PodsAnswers => ({}),
	)
	// The peek follows a row by key, so the worst case keeps the peeked states' own rows.
	return data === "worst" &&
		answers.search?.peek === undefined &&
		answers.pods !== undefined &&
		"ok" in answers.pods &&
		answers.pods.ok.data.length > 0
		? { ...answers, pods: { ok: { data: WORST, totalCount: 12_345 } } }
		: answers
}

export const lab = nativeShellLab("Infra Kubernetes pods", {
	path: "/lab/infra-k8s-pods",
	items: ITEMS,
	route: AppRoute.InfraKubernetesPods({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraKubernetesPods",
			PodsListPageNoDeps.pipe(Component.provide(podsIslandLayers(answers))),
			{
				...podsListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
