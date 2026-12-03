// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { hostsListPageSpec } from "../../native/pages/infra/hosts-list"
import { HOSTS_STATES, type HostsAnswers } from "../../native/pages/infra/hosts-list/fixture-data"
import { hostsIslandLayers } from "../../native/pages/infra/hosts-list/fixtures"
import { HostsListPageNoDeps } from "../../native/pages/infra/hosts-list/HostsListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { hosts as worstHosts } from "../worst-case-fixture"

// `/lab/infra-hosts?item=<state>&data=worst`: the hosts list (Effect UI) inside the real shell, over
// the states its parity baselines are drawn from; `data=worst` lists the worst-case hosts.

const ITEMS = [
	"loaded",
	"scope-saturated",
	"query",
	"filtered-empty",
	"custom-range",
	"setup-empty",
	"loading",
	"error",
] as const

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): HostsAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(HOSTS_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): HostsAnswers => ({}),
	)
	return data === "worst" && answers.hosts !== undefined && "ok" in answers.hosts
		? { ...answers, hosts: { ok: worstHosts("worst") } }
		: answers
}

export const lab = nativeShellLab("Infra hosts", {
	path: "/lab/infra-hosts",
	items: ITEMS,
	route: AppRoute.InfraHosts({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraHosts",
			HostsListPageNoDeps.pipe(Component.provide(hostsIslandLayers(answers))),
			{
				...hostsListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
