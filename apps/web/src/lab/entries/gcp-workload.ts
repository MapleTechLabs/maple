// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { workloadPageSpec } from "../../native/pages/infra-integrations/gcp-workload"
import {
	nameOf,
	searchOf,
	WORKLOAD_STATES,
	type WorkloadAnswers,
	workloadOf,
} from "../../native/pages/infra-integrations/gcp-workload/fixture-data"
import { workloadIslandLayers } from "../../native/pages/infra-integrations/gcp-workload/fixtures"
import { WorkloadPageNoDeps } from "../../native/pages/infra-integrations/gcp-workload/WorkloadPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/gcp-workload?item=<state>`: one Google Cloud workload (Effect UI) inside the real shell, over
// fixture series (a Cloud Run 5xx burst at peak instances, a Cloud SQL instance), in its parity states.

const ITEMS = [
	"run",
	"run-untraced",
	"sql",
	"sql-peek",
	"sql-peek-spans-loading",
	"sql-peek-spans-failed",
	"sql-top-queries-failed",
	"run-failed",
	"run-no-metrics",
	"run-charts-loading",
	"run-custom-range",
	"loading",
] as const

const answersOf = (item: string): WorkloadAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(WORKLOAD_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): WorkloadAnswers => ({ page: "run" }),
	)

export const lab = nativeShellLab("Google Cloud workload", {
	path: "/lab/gcp-workload",
	items: ITEMS,
	route: (item) => {
		const answers = answersOf(item)
		return AppRoute.InfraGcpResource({
			service: workloadOf(answers).service,
			name: nameOf(answers),
			search: searchOf(answers),
		})
	},
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage(
			"InfraGcpResource",
			WorkloadPageNoDeps.pipe(Component.provide(workloadIslandLayers(answers))),
			{
				...workloadPageSpec,
				props: (_route, envelope) => ({
					service: workloadOf(answers).service,
					name: nameOf(answers),
					search: searchOf(answers),
					...envelope,
				}),
			},
		)
	},
})
