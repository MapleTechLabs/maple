// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/sessions` state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { PAGE_SIZE } from "./fetch"
import { LocalSessionsPageNoDeps } from "./LocalSessionsPage"
import {
	localSessionsFixtureLayer,
	type SessionsFixtureAnswers,
	sessionRow,
	sessionsProps,
} from "./sessions-fixtures"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }

type State = Readonly<{ name: string; search: string; answers: SessionsFixtureAnswers }>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", search: "", answers: { list: "never", facets: "never" } },
	{ name: "loaded", search: "", answers: {} },
	{ name: "filtered", search: "errors=1&service=web&browser=Firefox&q=cart", answers: {} },
	{
		name: "more",
		search: "",
		answers: { list: { value: Arr.makeBy(PAGE_SIZE, (index) => sessionRow(index)) } },
	},
	{ name: "empty", search: "", answers: { list: { value: [] } } },
	{ name: "empty-filtered", search: "errors=1", answers: { list: { value: [] } } },
	{ name: "failed", search: "", answers: { list: FAILURE, facets: FAILURE } },
]

describe("local sessions parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalSessionsPageNoDeps,
			sessionsProps(state.search),
			localSessionsFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
