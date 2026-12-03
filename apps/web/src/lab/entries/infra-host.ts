// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { hostDetailPageSpec } from "../../native/pages/infra/host-detail"
import { HostDetailPageNoDeps } from "../../native/pages/infra/host-detail/HostDetailPage"
import {
	HOST_DETAIL_STATES,
	HOST_NAME,
	type HostDetailAnswers,
	SUMMARY,
} from "../../native/pages/infra/host-detail/fixture-data"
import { hostDetailIslandLayers } from "../../native/pages/infra/host-detail/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LONG_HOST, LONG_SERVICE } from "../worst-case-fixture"

// `/lab/infra-host?item=<state>&data=worst`: one container (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"no-data",
	"no-data-custom-range",
	"series-mixed",
	"no-cloud",
	"loading",
	"error",
] as const

const WORST = { ...SUMMARY, hostName: LONG_HOST, cloudRegion: LONG_SERVICE }

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): HostDetailAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(HOST_DETAIL_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): HostDetailAnswers => ({}),
	)
	return data === "worst" &&
		answers.summary !== undefined &&
		"ok" in answers.summary &&
		answers.summary.ok !== null
		? { ...answers, summary: { ok: WORST } }
		: answers
}

export const lab = nativeShellLab("Infra host", {
	path: "/lab/infra-host",
	items: ITEMS,
	route: AppRoute.InfraHost({ hostName: HOST_NAME, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraHost",
			HostDetailPageNoDeps.pipe(Component.provide(hostDetailIslandLayers(answers))),
			{
				...hostDetailPageSpec,
				props: (_route, envelope) => ({
					hostName: data === "worst" ? LONG_HOST : HOST_NAME,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
