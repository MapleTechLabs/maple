// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { SupabaseLogIssuesResponse, SupabaseProjectCallersResponse } from "@maple/domain/http"
import { Array as Arr, Option, String as Str } from "effect"
import { defineNativePage } from "../../native/island"
import { supabaseProjectPageSpec } from "../../native/pages/infra-integrations/supabase-project"
import {
	CALLERS,
	ISSUES,
	PROJECT_STATES,
	type ProjectAnswers,
	REF,
} from "../../native/pages/infra-integrations/supabase-project/fixture-data"
import { projectIslandLayers } from "../../native/pages/infra-integrations/supabase-project/fixtures"
import { SupabaseProjectPageNoDeps } from "../../native/pages/infra-integrations/supabase-project/SupabaseProjectPage"
import { project, status } from "../../native/pages/infra-integrations/supabase-list/fixture-data"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/infra-supabase-project?item=<state>&data=worst`: one Supabase project (Effect UI) inside the
// real shell, over the states its parity baselines are drawn from; `data=worst` gives it long names.

const ITEMS = [
	"loaded",
	"saturated",
	"quiet",
	"logs-off",
	"metrics-off",
	"no-metrics",
	"queries-failed",
	"panels-failed",
	"timeseries-error",
	"unknown-project",
	"custom-range",
	"charts-loading",
	"reads-loading",
	"status-error",
	"loading",
] as const

const LONG_NAME = "payments-reconciliation-service-with-an-unreasonably-long-name"

const WORST: ProjectAnswers = {
	status: { ok: status({}, [{ ...project(REF, LONG_NAME, true), region: "ap-southeast-2" }]) },
	callers: {
		ok: new SupabaseProjectCallersResponse({
			callers: Arr.map(CALLERS.callers, (caller) => ({
				...caller,
				serviceName: `${caller.serviceName}-${LONG_NAME}`,
			})),
		}),
	},
	issues: {
		ok: new SupabaseLogIssuesResponse({
			issues: Arr.map(ISSUES.issues, (issue) => ({
				...issue,
				message: `${issue.message}: ${Str.repeat(6)("a very long detail that keeps going ")}`,
			})),
		}),
	},
}

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): ProjectAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(PROJECT_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): ProjectAnswers => ({}),
	)
	return data === "worst" && answers.status !== undefined && "ok" in answers.status
		? { ...answers, ...WORST }
		: answers
}

export const lab = nativeShellLab("Infra Supabase project", {
	path: "/lab/infra-supabase-project",
	items: ITEMS,
	route: AppRoute.InfraSupabaseProject({ projectRef: REF, search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraSupabaseProject",
			SupabaseProjectPageNoDeps.pipe(Component.provide(projectIslandLayers(answers))),
			{
				...supabaseProjectPageSpec,
				props: (_route, envelope) => ({
					projectRef: answers.projectRef ?? REF,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
