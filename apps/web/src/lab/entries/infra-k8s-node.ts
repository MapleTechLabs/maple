// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { nodeDetailPageSpec } from "../../native/pages/infra/node-detail"
import { NodeDetailPageNoDeps } from "../../native/pages/infra/node-detail/NodeDetailPage"
import {
	NODE_DETAIL_STATES,
	NODE_NAME,
	type NodeDetailAnswers,
	SUMMARY,
} from "../../native/pages/infra/node-detail/fixture-data"
import { nodeDetailIslandLayers } from "../../native/pages/infra/node-detail/fixtures"
import { pod } from "../../native/pages/infra/kit/k8s-fixture-data"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_HOST, LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-k8s-node?item=<state>&data=worst`: one Kubernetes node (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"bare-summary",
	"no-data",
	"summary-failed",
	"pods-failed",
	"pods-loading",
	"series-failed",
	"custom-range",
	"loading",
] as const

const WORST_SUMMARY = { ...SUMMARY, nodeName: LONG_HOST, containerRuntime: `containerd://${LONG_SERVICE}` }
const WORST_PODS = Arr.map([0.99, 0.6, 0.01], (saturation, index) =>
	pod(`${LONG_SERVICE}-${index}`, saturation, { namespace: LONG_SERVICE, deploymentName: LONG_SERVICE }),
)

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): NodeDetailAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(NODE_DETAIL_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): NodeDetailAnswers => ({}),
	)
	const hasSummary = answers.summary !== undefined && "ok" in answers.summary && answers.summary.ok !== null
	const hasPods = answers.pods !== undefined && "ok" in answers.pods && answers.pods.ok.data.length > 0
	// The worst case swaps in long names where the state shows both a summary and pods.
	return data === "worst" && hasSummary && hasPods
		? {
				...answers,
				summary: { ok: WORST_SUMMARY },
				pods: { ok: { data: WORST_PODS, totalCount: WORST_PODS.length } },
			}
		: answers
}

export const lab = nativeShellLab("Infra Kubernetes node", {
	path: "/lab/infra-k8s-node",
	items: ITEMS,
	route: AppRoute.InfraKubernetesNode({ nodeName: NODE_NAME, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraKubernetesNode",
			NodeDetailPageNoDeps.pipe(Component.provide(nodeDetailIslandLayers(answers))),
			{
				...nodeDetailPageSpec,
				props: (_route, envelope) => ({
					nodeName: data === "worst" ? LONG_HOST : NODE_NAME,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
