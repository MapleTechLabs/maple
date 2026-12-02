// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { sourceDetailPageSpec } from "../../native/pages/sources/detail"
import { detailIslandFixturePage } from "../../native/pages/sources/detail-fixtures"
import { type DetailAnswers, DETAIL_STATES } from "../../native/pages/sources/detail-states"
import { RULED } from "../../native/pages/sources/detail-fixture-data"
import { toPublicSourceId } from "../../page/sources/kit/shared"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/source-detail?item=<state>&data=worst`: one source (Effect UI) inside the real shell, over
// the same answers its parity baselines are drawn from.

const ITEMS: readonly [string, ...ReadonlyArray<string>] = [
	"overview",
	...Arr.filter(
		Arr.map(DETAIL_STATES, ([name]) => name),
		(name) => name !== "overview",
	),
]

/** A name with no break point, as a cluster or bucket can be called. */
const WORST_NAME = "payments-eu-west-1-production-checkout-reconciliation-worker-blue-green-canary"

const answersOf = (item: string, data: LabData): DetailAnswers => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(DETAIL_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): DetailAnswers => ({ source: RULED }),
	)
	const source = found.source
	return data === "worst" && source !== null
		? {
				...found,
				source: { ...source, name: WORST_NAME },
				list: { ok: [{ ...source, name: WORST_NAME }] },
			}
		: found
}

export const lab = nativeShellLab("Source detail", {
	path: "/lab/source-detail",
	items: ITEMS,
	route: AppRoute.Source({ sourceId: toPublicSourceId(RULED.id), search: {} }),
	orgId: "org_lab_sources",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage("SourceDetail", detailIslandFixturePage(answers), {
			...sourceDetailPageSpec,
			props: (_route, envelope) => ({
				sourceId: answers.source === null ? "nope" : toPublicSourceId(answers.source.id),
				search: answers.tab === undefined ? {} : { tab: answers.tab },
				...envelope,
				// The grants come from the session, as with Clerk.
				context: {
					...envelope.context,
					requiresSession: answers.grants !== undefined,
					hasProfiling: answers.profiling === true,
				},
			}),
		})
	},
})
