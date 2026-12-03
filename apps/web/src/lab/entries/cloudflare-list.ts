// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { cloudflareListPageSpec } from "../../native/pages/infra-integrations/cloudflare-list"
import { CloudflareListPageNoDeps } from "../../native/pages/infra-integrations/cloudflare-list/CloudflareListPage"
import {
	CLOUDFLARE_STATES,
	type CloudflareAnswers,
} from "../../native/pages/infra-integrations/cloudflare-list/fixture-data"
import { cloudflareIslandLayers } from "../../native/pages/infra-integrations/cloudflare-list/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/cloudflare-list?item=<state>`: the Cloudflare list (Effect UI) inside the real shell, over a
// copy of production data in the states its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"loading",
	"status-failed",
	"not-connected",
	"needs-permissions",
	"data-loading",
	"workers",
	"queues",
	"zones-scoped",
	"zones-query",
	"zones-query-empty",
	"workers-previews",
	"workers-scoped",
	"no-sparks",
	"collecting",
	"no-traffic",
	"discovering",
	"stalled",
	"multi-account",
	"multi-account-workers",
	"multi-account-scoped",
	"custom-range",
] as const

const answersOf = (item: string): CloudflareAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(CLOUDFLARE_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): CloudflareAnswers => ({}),
	)

export const lab = nativeShellLab("Cloudflare list", {
	path: "/lab/cloudflare-list",
	items: ITEMS,
	route: AppRoute.InfraCloudflare({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage(
			"InfraCloudflare",
			CloudflareListPageNoDeps.pipe(Component.provide(cloudflareIslandLayers(answers))),
			{
				...cloudflareListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
