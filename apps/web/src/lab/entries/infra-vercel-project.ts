// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { VercelIntegrationStatus, VercelProjectStatus } from "@maple/domain/http"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { vercelProjectPageSpec } from "../../native/pages/infra-integrations/vercel-project"
import {
	PROJECT_ID,
	PROJECT_STATES,
	type ProjectAnswers,
} from "../../native/pages/infra-integrations/vercel-project/fixture-data"
import { vercelProjectIslandLayers } from "../../native/pages/infra-integrations/vercel-project/fixtures"
import { VercelProjectPageNoDeps } from "../../native/pages/infra-integrations/vercel-project/VercelProjectPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/infra-vercel-project?item=<state>&data=worst`: one Vercel project (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from: every tab, and each section loaded,
// empty, failed and with its drain off. `data=worst` gives the project a long name.

const ITEMS = [
	"loaded",
	"default-drains",
	"logs-off",
	"breakdown-by-status",
	"breakdown-filtered",
	"breakdown-failed",
	"requests-failed",
	"detail-failed",
	"functions",
	"functions-route",
	"functions-traces-off",
	"functions-failed",
	"builds",
	"builds-empty",
	"builds-failed",
	"users",
	"users-picked",
	"users-off",
	"users-empty",
	"ai-gateway",
	"ai-gateway-empty",
	"ai-gateway-off",
	"ai-gateway-loading",
	"custom-range",
	"unknown-project",
	"charts-loading",
	"reads-loading",
	"status-error",
	"loading",
] as const

const LONG = "-with-a-project-name-that-keeps-going-and-going-past-the-title"

/** A long project name, so the title and breadcrumb truncate. */
const worstStatus = (status: VercelIntegrationStatus) =>
	new VercelIntegrationStatus({
		...status,
		projects: Arr.map(status.projects, (project) =>
			project.id === PROJECT_ID
				? new VercelProjectStatus({ ...project, name: `${project.name}${LONG}` })
				: project,
		),
	})

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): ProjectAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(PROJECT_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): ProjectAnswers => ({}),
	)
	return data === "worst" && answers.status !== undefined && "ok" in answers.status
		? { ...answers, status: { ok: worstStatus(answers.status.ok) } }
		: answers
}

export const lab = nativeShellLab("Infra Vercel project", {
	path: "/lab/infra-vercel-project",
	items: ITEMS,
	route: AppRoute.InfraVercelProject({ projectId: PROJECT_ID, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraVercelProject",
			VercelProjectPageNoDeps.pipe(Component.provide(vercelProjectIslandLayers(answers))),
			{
				...vercelProjectPageSpec,
				props: (_route, envelope) => ({
					projectId: answers.projectId ?? PROJECT_ID,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
