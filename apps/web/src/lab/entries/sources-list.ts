// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { sourcesListPageSpec } from "../../native/pages/sources"
import { listIslandFixturePage } from "../../native/pages/sources/list-fixtures"
import { type ListAnswers, LIST_STATES } from "../../native/pages/sources/list-states"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/sources-list?item=<state>&data=worst`: the sources list (Effect UI) inside the real shell,
// over the same answers its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"member",
	"volumes-loading",
	"volumes-failed",
	"one-source",
	"empty",
	"empty-member",
	"search",
	"search-none",
	"resuming",
	"loading",
	"failed",
] as const

/** A name with no break point, as a cluster or bucket can be called. */
const WORST_NAME = "payments-eu-west-1-production-checkout-reconciliation-worker-blue-green-canary"

const answersOf = (item: (typeof ITEMS)[number], data: LabData): ListAnswers => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(LIST_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): ListAnswers => ({}),
	)
	return data === "worst" && found.list !== undefined && "ok" in found.list
		? {
				...found,
				list: {
					ok: Arr.map(found.list.ok, (source, index) =>
						source.is_default ? source : { ...source, name: `${WORST_NAME}-${index}` },
					),
				},
			}
		: found
}

export const lab = nativeShellLab("Sources list", {
	path: "/lab/sources-list",
	items: ITEMS,
	route: AppRoute.Sources({ search: {} }),
	orgId: "org_lab_sources",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage("SourcesList", listIslandFixturePage(answers), {
			...sourcesListPageSpec,
			props: (_route, envelope) => ({
				search: { q: answers.q },
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: answers.grants !== undefined },
			}),
		})
	},
})
