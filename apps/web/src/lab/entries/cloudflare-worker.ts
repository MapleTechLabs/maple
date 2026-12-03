// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { workerPageSpec } from "../../native/pages/infra-integrations/cloudflare-worker"
import {
	SCRIPT,
	WORKER_STATES,
	type WorkerAnswers,
} from "../../native/pages/infra-integrations/cloudflare-worker/fixture-data"
import { workerIslandLayers } from "../../native/pages/infra-integrations/cloudflare-worker/fixtures"
import { WorkerPageNoDeps } from "../../native/pages/infra-integrations/cloudflare-worker/WorkerPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/cloudflare-worker?item=<state>`: one Cloudflare Worker (Effect UI) inside the real shell, over a
// copy of production data in the states its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"loading",
	"charts-loading",
	"detail-failed",
	"no-traces",
	"releases-loading",
	"durable-objects",
	"unknown-worker",
	"multi-account",
	"custom-range",
] as const

const answersOf = (item: string): WorkerAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(WORKER_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): WorkerAnswers => ({}),
	)

export const lab = nativeShellLab("Cloudflare Worker", {
	path: "/lab/cloudflare-worker",
	items: ITEMS,
	route: AppRoute.InfraCloudflareWorker({ scriptName: SCRIPT, search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage(
			"InfraCloudflareWorker",
			WorkerPageNoDeps.pipe(Component.provide(workerIslandLayers(answers))),
			{
				...workerPageSpec,
				props: (_route, envelope) => ({
					scriptName: answers.scriptName ?? SCRIPT,
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
