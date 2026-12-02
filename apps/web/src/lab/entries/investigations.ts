// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { investigationsListPageSpec } from "../../native/pages/investigations/list"
import {
	LIST_ROWS,
	listInvestigation,
	PAUSED_BUDGET,
} from "../../native/pages/investigations/list/fixture-wire"
import {
	firstPageOnly,
	type ListAnswers,
	listIslandFixturePage,
	type ListSeed,
} from "../../native/pages/investigations/list/fixtures"
import type { InvestigationsSearch } from "../../route/search"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/investigations?item=<state>&data=worst`: the investigations list (Effect UI) inside the real
// shell, one state at a time, over fixtures. The list keys work on the loaded states (J / K / arrows,
// Enter, Escape); reads and writes go nowhere.

const ITEMS = [
	"loaded",
	"history",
	"first-run",
	"no-traces",
	"card-gate",
	"analyst",
	"budget-paused",
	"has-more",
	"filtered-empty",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const LONG =
	" while the EU payments cluster failed over to the standby region during the long holiday freeze window"

/** The rows, every headline stretched past its row for `?data=worst`. */
const rowsOf = (data: LabData) =>
	data === "worst"
		? Arr.map(LIST_ROWS, (row) => ({
				...row,
				snapshot: { ...row.snapshot, title: `${row.snapshot.title}${LONG}` },
			}))
		: LIST_ROWS

const MANY = Arr.map(Arr.range(1, 12), (n) => listInvestigation(n, n * 9, { status: "diagnosed" }))

type LabState = Readonly<{
	answers: ListAnswers
	search?: typeof InvestigationsSearch.Type
	seed?: ListSeed
	analyst?: boolean
	gate?: "trial"
}>

const stateOf = (item: Item, data: LabData): LabState => {
	const loaded: ListAnswers = { page: firstPageOnly(rowsOf(data)) }
	switch (item) {
		case "loaded":
			return { answers: loaded }
		case "history":
			return { answers: loaded, search: { view: "history" } }
		case "first-run":
			return { answers: { page: firstPageOnly([]) } }
		case "no-traces":
			return {
				answers: {
					page: firstPageOnly([]),
					presence: Effect.succeed({ traces: { status: "absent", lastSeenMs: null } }),
				},
			}
		case "card-gate":
			return { answers: loaded, gate: "trial" }
		case "analyst":
			return { answers: { ...loaded, grants: Policy.grantsOf(["org:analyst"]) }, analyst: true }
		case "budget-paused":
			return { answers: { ...loaded, budget: Effect.succeed(PAUSED_BUDGET) } }
		case "has-more":
			return { answers: { page: firstPageOnly(MANY, "cursor-2") } }
		case "filtered-empty":
			return { answers: loaded, search: { kind: "anomaly" } }
		case "loading":
			return { answers: { page: () => null } }
		case "failed":
			return { answers: { page: () => Effect.fail(toLoadFailure(new Error("The API is down"))) } }
	}
}

export const lab = nativeShellLab("Investigations", {
	path: "/lab/investigations",
	items: ITEMS,
	route: AppRoute.Investigations({ search: {} }),
	orgId: "org_lab_investigations",
	page: (item, data) => {
		const state = stateOf(item, data)
		const search = state.search ?? {}
		return defineNativePage(
			"InvestigationsList",
			listIslandFixturePage(search, state.answers, state.seed),
			{
				...investigationsListPageSpec,
				// The lab's search, session and card gate are the item's, whatever the shell says.
				props: (_route, envelope) => ({
					...envelope,
					search,
					context: {
						...envelope.context,
						requiresSession: state.analyst === true,
						aiCardGate: state.gate ?? null,
					},
				}),
			},
		)
	},
})
