// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { zonePageSpec } from "../../native/pages/infra-integrations/cloudflare-zone"
import {
	ZONE,
	ZONE_STATES,
	type ZoneAnswers,
} from "../../native/pages/infra-integrations/cloudflare-zone/fixture-data"
import { zoneIslandLayers } from "../../native/pages/infra-integrations/cloudflare-zone/fixtures"
import { ZonePageNoDeps } from "../../native/pages/infra-integrations/cloudflare-zone/ZonePage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/cloudflare-zone?item=<state>`: one Cloudflare zone (Effect UI) inside the real shell, over a
// copy of production data in the states its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"loading",
	"charts-loading",
	"detail-failed",
	"breakdown-failed",
	"breakdown-loading",
	"dns",
	"dns-failed",
	"security",
	"filtered",
	"path-contains",
	"custom-range",
] as const

const answersOf = (item: string): ZoneAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(ZONE_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): ZoneAnswers => ({}),
	)

export const lab = nativeShellLab("Cloudflare zone", {
	path: "/lab/cloudflare-zone",
	items: ITEMS,
	route: AppRoute.InfraCloudflareZone({ zoneName: ZONE, search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage(
			"InfraCloudflareZone",
			ZonePageNoDeps.pipe(Component.provide(zoneIslandLayers(answers))),
			{
				...zonePageSpec,
				props: (_route, envelope) => ({ zoneName: ZONE, search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
