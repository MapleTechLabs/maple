// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { VercelIntegrationStatus, VercelProjectStatus, VercelTeam } from "@maple/domain/http"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { vercelListPageSpec } from "../../native/pages/infra-integrations/vercel-list"
import {
	VERCEL_STATES,
	type VercelAnswers,
} from "../../native/pages/infra-integrations/vercel-list/fixture-data"
import { vercelListIslandLayers } from "../../native/pages/infra-integrations/vercel-list/fixtures"
import { VercelListPageNoDeps } from "../../native/pages/infra-integrations/vercel-list/VercelListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/infra-vercel?item=<state>&data=worst`: the Vercel list (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from; `data=worst` gives the projects long names.

const ITEMS = [
	"loaded",
	"scoped",
	"searched",
	"searched-empty",
	"traces-only",
	"panels-failed",
	"panels-empty",
	"custom-range",
	"no-data",
	"charts-loading",
	"reads-loading",
	"projects-error",
	"projects-loading",
	"not-connected",
	"status-error",
	"loading",
] as const

const LONG = "-with-a-project-name-that-keeps-going-and-going-past-its-column"

/** Long project and team names, so truncation shows. */
const worstStatus = (status: VercelIntegrationStatus) =>
	new VercelIntegrationStatus({
		...status,
		team:
			status.team === null
				? null
				: new VercelTeam({ ...status.team, name: `${status.team.name}${LONG}` }),
		projects: Arr.map(
			status.projects,
			(project) => new VercelProjectStatus({ ...project, name: `${project.name}${LONG}` }),
		),
	})

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): VercelAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(VERCEL_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): VercelAnswers => ({}),
	)
	return data === "worst" && answers.status !== undefined && "ok" in answers.status
		? { ...answers, status: { ok: worstStatus(answers.status.ok) } }
		: answers
}

export const lab = nativeShellLab("Infra Vercel", {
	path: "/lab/infra-vercel",
	items: ITEMS,
	route: AppRoute.InfraVercel({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraVercel",
			VercelListPageNoDeps.pipe(Component.provide(vercelListIslandLayers(answers))),
			{
				...vercelListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
