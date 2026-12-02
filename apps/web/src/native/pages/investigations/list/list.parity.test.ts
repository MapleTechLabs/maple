// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit investigations list drew before it was
// removed (`__parity__/<state>.html`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { InvestigationsSearch } from "../../../../route/search"
import { LIST_ROWS, listInvestigation, PAUSED_BUDGET } from "./fixture-wire"
import {
	firstPageOnly,
	type ListAnswers,
	listFixtureLayer,
	listFixtureProps,
	type ListSeed,
	seededListPage,
} from "./fixtures"

type Search = typeof InvestigationsSearch.Type

type State = Readonly<{
	answers: ListAnswers
	search?: Search
	seed?: ListSeed
	gate?: "trial"
	/** The session's grants; without them the page reads no session and holds every permission. */
	grants?: ReadonlyArray<Policy.Permission>
}>

const DOWN = toLoadFailure(new Error("The API is down"))
const ONLY_HISTORY = [Arr.getUnsafe(LIST_ROWS, 2), Arr.getUnsafe(LIST_ROWS, 3)]
const MANY = Arr.map(Arr.range(1, 9), (n) => listInvestigation(n, n * 7, { status: "diagnosed" }))

const rows = (data = LIST_ROWS, nextCursor: string | null = null): ListAnswers => ({
	page: firstPageOnly(data, nextCursor),
})
const presence = (status: "absent" | "present"): ListAnswers => ({
	...rows([]),
	presence: Effect.succeed({ traces: { status, lastSeenMs: status === "present" ? 0 : null } }),
})
const PAUSED: ListAnswers = { ...rows(), budget: Effect.succeed(PAUSED_BUDGET) }
const ANALYST = Policy.grantsOf(["org:analyst"])
const MEMBER = Policy.grantsOf(["org:member"])

const STATES: ReadonlyArray<readonly [string, State]> = [
	["loading", { answers: { page: () => null } }],
	["failed", { answers: { page: () => Effect.fail(DOWN) } }],
	["first-run", { answers: presence("present") }],
	["first-run-no-traces", { answers: presence("absent") }],
	["first-run-card-gate", { answers: presence("present"), gate: "trial" }],
	["first-run-analyst", { answers: rows([]), grants: ANALYST }],
	["active", { answers: rows() }],
	["history", { answers: rows(), search: { view: "history" } }],
	["active-empty", { answers: rows(ONLY_HISTORY) }],
	["filtered-empty", { answers: rows(), search: { kind: "anomaly" } }],
	["kind-question", { answers: rows(), search: { kind: "question" } }],
	["searched", { answers: rows(), search: { q: "checkout" } }],
	["sorted-severity", { answers: rows(), search: { sort: "severity" } }],
	["sorted-oldest", { answers: rows(), search: { dir: "asc" } }],
	["has-more", { answers: rows(MANY, "cursor-2") }],
	["loading-more", { answers: rows(MANY, "cursor-2"), seed: { cursors: ["cursor-2"] } }],
	["focused", { answers: rows(), seed: { focusedIndex: 0 } }],
	["typed", { answers: rows(), seed: { subject: "Why is checkout slow?" } }],
	["creating", { answers: rows(), seed: { isCreating: true } }],
	["budget-paused", { answers: PAUSED }],
	["budget-paused-member", { answers: PAUSED, grants: MEMBER }],
	["analyst", { answers: rows(), grants: ANALYST }],
	["card-gate", { answers: rows(), gate: "trial" }],
	["search-draft", { answers: rows(), seed: { searchDraft: "pay" } }],
]

describe("investigations list parity", () => {
	it.each(STATES)("draws %s", async (name, state) => {
		const search = state.search ?? {}
		const html = await componentHtml(
			seededListPage(search, state.seed),
			listFixtureProps(search, { requiresSession: state.grants !== undefined, aiCardGate: state.gate }),
			listFixtureLayer({ ...state.answers, grants: state.grants }),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
