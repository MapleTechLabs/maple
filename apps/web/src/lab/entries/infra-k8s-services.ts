// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { serviceLensPageSpec } from "../../native/pages/infra/service-lens"
import { ServiceLensPageNoDeps } from "../../native/pages/infra/service-lens/ServiceLensPage"
import {
	LINKED,
	RAIL_NAMES,
	RAIL_WORKLOADS,
	SERVICE_LENS_STATES,
	type ServiceLensAnswers,
} from "../../native/pages/infra/service-lens/fixture-data"
import { serviceLensIslandLayers } from "../../native/pages/infra/service-lens/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-k8s-services?item=<state>&data=worst`: the Kubernetes service lens (Effect UI) inside
// the real shell, over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"index-pick",
	"index-no-linked",
	"no-workload",
	"overview-failed",
	"pods-failed",
	"cpu-failed",
	"pods-empty",
	"top-of-many",
	"one-node",
	"rail-failed",
	"custom-range",
	"index-loading",
	"loading",
] as const

/** Every service and workload name long, the picked one among them. */
const worst = (answers: ServiceLensAnswers): ServiceLensAnswers => {
	const long = (name: string) => `${LONG_SERVICE}-${name}`
	const rename = <R extends { serviceName: string; workloadName: string; namespace: string }>(
		row: R,
	): R => ({
		...row,
		serviceName: long(row.serviceName),
		workloadName: long(row.workloadName),
		namespace: LONG_SERVICE,
	})
	return {
		...answers,
		serviceName: answers.serviceName === undefined ? undefined : long(answers.serviceName),
		names: answers.names === undefined ? undefined : { ok: Arr.map(RAIL_NAMES, long) },
		workloads: answers.workloads === undefined ? undefined : { ok: Arr.map(RAIL_WORKLOADS, rename) },
		linked:
			answers.linked !== undefined && "ok" in answers.linked && answers.linked.ok.length > 0
				? { ok: Arr.map(LINKED, rename) }
				: answers.linked,
	}
}

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): ServiceLensAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(SERVICE_LENS_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): ServiceLensAnswers => ({}),
	)
	return data === "worst" ? worst(answers) : answers
}

export const lab = nativeShellLab("Infra Kubernetes services", {
	path: "/lab/infra-k8s-services",
	items: ITEMS,
	route: AppRoute.InfraKubernetesServices({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraKubernetesServiceLens",
			ServiceLensPageNoDeps.pipe(Component.provide(serviceLensIslandLayers(answers))),
			{
				...serviceLensPageSpec,
				props: (_route, envelope) => ({
					serviceName: answers.serviceName ?? null,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
