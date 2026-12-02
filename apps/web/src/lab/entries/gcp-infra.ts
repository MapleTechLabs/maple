// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { gcpListPageSpec } from "../../native/pages/infra-integrations/gcp-list"
import {
	GCP_LIST_STATES,
	type GcpListAnswers,
	searchOf,
} from "../../native/pages/infra-integrations/gcp-list/fixture-data"
import { gcpListIslandLayers } from "../../native/pages/infra-integrations/gcp-list/fixtures"
import { GcpListPageNoDeps } from "../../native/pages/infra-integrations/gcp-list/GcpListPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/gcp-infra?item=<state>`: the Google Cloud list (Effect UI) inside the real shell, over fixtures
// that reproduce the Paper artboards (three projects, problems first), in its parity states.

const ITEMS = [
	"services",
	"pubsub",
	"cloud-sql",
	"project",
	"region",
	"searched",
	"scoped",
	"resources",
	"resources-filtered",
	"resources-empty",
	"waiting",
	"metrics-off",
	"setup-pending",
	"not-connected",
	"loading",
	"fleet-loading",
	"sparks-loading",
	"charts-loading",
	"cloud-sql-inventory-loading",
	"resources-loading",
	"status-failed",
	"fleet-failed",
	"resources-failed",
	"custom-range",
] as const

const answersOf = (item: string): GcpListAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(GCP_LIST_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): GcpListAnswers => ({}),
	)

export const lab = nativeShellLab("Google Cloud", {
	path: "/lab/gcp-infra",
	items: ITEMS,
	route: AppRoute.InfraGcp({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage(
			"InfraGcp",
			GcpListPageNoDeps.pipe(Component.provide(gcpListIslandLayers(answers))),
			{ ...gcpListPageSpec, props: (_route, envelope) => ({ search: searchOf(answers), ...envelope }) },
		)
	},
})
