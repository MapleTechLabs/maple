// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Number as Num, Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { nodesListPageSpec } from "../../pages/infra/nodes-list"
import { node, NODES_STATES, type NodesAnswers } from "../../pages/infra/nodes-list/fixture-data"
import { nodesIslandLayers } from "../../pages/infra/nodes-list/fixtures"
import { NodesListPageNoDeps } from "../../pages/infra/nodes-list/NodesListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_HOST } from "../worst-case-fixture"

// `/lab/infra-k8s-nodes?item=<state>&data=worst`: the Kubernetes nodes list (Effect UI) inside the
// real shell, over the states its parity baselines are drawn from; `data=worst` lists long names.

const ITEMS = [
	"loaded",
	"status-ended",
	"query",
	"filtered",
	"filtered-empty",
	"status-empty",
	"filtered-none",
	"facets-failed",
	"custom-range",
	"setup-empty",
	"loading",
	"error",
] as const

const WORST = Arr.map([0.99, 0.6, 0.01], (cpu, index) =>
	node(`${LONG_HOST}-${index}`, cpu, {
		kubeletVersion: "v1.31.0-eks-a737599-long-build-suffix",
		cpuAllocatable: 192,
		cpuUsage: Num.multiply(cpu, 192),
		memoryAllocatable: 1.5e12,
		memoryUsage: 1.4e12,
		uptime: Num.multiply(86_400, 900),
	}),
)

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): NodesAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(NODES_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): NodesAnswers => ({}),
	)
	return data === "worst" &&
		answers.nodes !== undefined &&
		"ok" in answers.nodes &&
		answers.nodes.ok.length > 0
		? { ...answers, nodes: { ok: WORST } }
		: answers
}

export const lab = nativeShellLab("Infra Kubernetes nodes", {
	path: "/lab/infra-k8s-nodes",
	items: ITEMS,
	route: AppRoute.InfraKubernetesNodes({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraKubernetesNodes",
			NodesListPageNoDeps.pipe(Component.provide(nodesIslandLayers(answers))),
			{
				...nodesListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
