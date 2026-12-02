// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option, Record as Rec } from "effect"
import { NO_INTEGRATIONS_CONNECTED } from "../../data/infra-surfaces"
import { defineNativePage } from "../../native/island"
import { overviewPageSpec } from "../../native/pages/infra/overview"
import {
	NOW,
	OVERVIEW_STATES,
	type OverviewAnswers,
	settledInfra,
} from "../../native/pages/infra/overview/fixture-data"
import { overviewIslandLayers } from "../../native/pages/infra/overview/fixtures"
import { OverviewPageNoDeps } from "../../native/pages/infra/overview/OverviewPage"
import { AppRoute } from "../../route"
import { buildInfraLabFixture } from "../infra-fixture"
import { nativeShellLab } from "../native-shell-lab"
import { finding } from "../worst-case-fixture"

// `/lab/infra-overview?item=<state>&data=worst`: the `/infra` overview (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from and a seven-source fleet (`fleet`);
// `data=worst` adds a host finding with a long name and detail.

const ITEMS = ["fleet", ...Arr.map(OVERVIEW_STATES, ([name]) => name)] as const

/** The old `/lab/infra` overview: seven sources summarised from realistic rows. */
const FLEET: OverviewAnswers = {
	presence: { ok: ["hosts", "containers", "k8sPods"] },
	integrations: {
		...NO_INTEGRATIONS_CONNECTED,
		cloudflare: true,
		railway: true,
		vercel: true,
		planetscale: true,
	},
	sources: Rec.fromEntries(
		Arr.map(buildInfraLabFixture(NOW).summaries, ([id, summary]) => [id, { ok: { summary } }]),
	),
}

const answersOf = (item: string, data: "demo" | "worst"): OverviewAnswers => {
	const answers =
		item === "fleet"
			? FLEET
			: Option.getOrElse(
					Option.map(
						Arr.findFirst(OVERVIEW_STATES, ([name]) => name === item),
						([, found]) => found,
					),
					(): OverviewAnswers => ({}),
				)
	const hosts = answers.sources?.hosts
	if (data !== "worst" || hosts === undefined || !("ok" in hosts) || hosts.ok.summary === null)
		return answers
	const summary = hosts.ok.summary
	return {
		...answers,
		sources: {
			...answers.sources,
			hosts: { ok: { summary: { ...summary, findings: [finding("worst"), ...summary.findings] } } },
		},
	}
}

export const lab = nativeShellLab("Infra overview", {
	path: "/lab/infra-overview",
	items: ITEMS,
	route: AppRoute.Infra({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraOverview",
			OverviewPageNoDeps.pipe(Component.provide(overviewIslandLayers(answers))),
			{
				...overviewPageSpec,
				props: (_route, envelope) => ({
					search: answers.search ?? {},
					...envelope,
					context: {
						...envelope.context,
						infra: { ...settledInfra(answers.integrations), remembered: null },
					},
				}),
			},
		)
	},
})
