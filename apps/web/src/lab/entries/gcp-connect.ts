// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { gcpLayer, gcpProps, seededGcpCard } from "../../native/pages/integrations/providers/gcp-fixtures"
import { GCP_STATES } from "../../native/pages/integrations/providers/gcp-states"
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/gcp-connect?item=<state>`: Google Cloud's card with its connect dialog and setup wizard (Effect
// UI) inside the real shell, in every parity state (`gcp-states`): choose (with the log filter field),
// method, apply (script, Terraform, Alchemy, manual), waiting, removal. The configure states come first.

const NAMES = Arr.dedupe(Arr.map(GCP_STATES, ([name]) => name))
const isConfigure = Str.startsWith("configure")
const ITEMS: readonly [string, ...Array<string>] = [
	"configure-choose",
	...Arr.filter(
		[...Arr.filter(NAMES, isConfigure), ...Arr.filter(NAMES, (name) => !isConfigure(name))],
		(name) => name !== "configure-choose",
	),
]

/** The card as the state left it, its answers provided, with the page's gutter around it. */
const cardPage = (item: string) => {
	const c = Option.getOrElse(
		Option.map(
			Arr.findFirst(GCP_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		() => ({}),
	)
	const Card = seededGcpCard(c).pipe(Component.provide(gcpLayer(c)))
	return Html.component({ name: "LabGcpCard", model: Schema.Struct({}), message: Schema.Never }).make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) =>
			h.div.class("mx-auto w-full max-w-5xl p-6").children(Card(h, { key: item, props: gcpProps() })),
	})
}

export const lab = nativeShellLab("Google Cloud connect flow", {
	path: "/lab/gcp-connect",
	items: ITEMS,
	route: AppRoute.NotFound({ path: "/lab/gcp-connect" }),
	orgId: "org_lab_gcp",
	page: (item) =>
		labShellPage("LabGcpConnect", cardPage(item), {}, [
			{ label: "Lab" },
			{ label: "Google Cloud connect flow" },
		]),
})
