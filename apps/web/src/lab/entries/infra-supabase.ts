// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { supabaseListPageSpec } from "../../native/pages/infra-integrations/supabase-list"
import {
	project,
	row,
	status,
	SUPABASE_STATES,
	type SupabaseAnswers,
} from "../../native/pages/infra-integrations/supabase-list/fixture-data"
import { supabaseIslandLayers } from "../../native/pages/infra-integrations/supabase-list/fixtures"
import { SupabaseListPageNoDeps } from "../../native/pages/infra-integrations/supabase-list/SupabaseListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/infra-supabase?item=<state>&data=worst`: the Supabase list (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from; `data=worst` gives the projects long names.

const ITEMS = [
	"loaded",
	"revoked",
	"panels-loading",
	"panels-failed",
	"no-logs",
	"quiet",
	"orphaned",
	"custom-range",
	"no-projects",
	"not-connected",
	"not-configured",
	"projects-loading",
	"projects-error",
	"loading",
	"status-error",
] as const

const LONG_REF = "longprojectrefaaaaaa"

const WORST: SupabaseAnswers = {
	status: {
		ok: status({ organization: { id: "o1", slug: "acme", name: "Acme Retail International Holdings" } }, [
			project(LONG_REF, "payments-reconciliation-service-with-an-unreasonably-long-name", true),
			project("storefrontaaaaaaaaaa", "storefront", true, "PAUSING"),
		]),
	},
	projects: { ok: [row(LONG_REF, { connectionsMax: 59, cpuAvg: 0.97, requestsPerMinute: 123_456 })] },
}

const answersOf = (item: (typeof ITEMS)[number], data: "demo" | "worst"): SupabaseAnswers => {
	const answers = Option.getOrElse(
		Option.map(
			Arr.findFirst(SUPABASE_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): SupabaseAnswers => ({}),
	)
	return data === "worst" && answers.projects !== undefined && "ok" in answers.projects
		? { ...answers, ...WORST }
		: answers
}

export const lab = nativeShellLab("Infra Supabase", {
	path: "/lab/infra-supabase",
	items: ITEMS,
	route: AppRoute.InfraSupabase({ search: {} }),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage(
			"InfraSupabase",
			SupabaseListPageNoDeps.pipe(Component.provide(supabaseIslandLayers(answers))),
			{
				...supabaseListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
