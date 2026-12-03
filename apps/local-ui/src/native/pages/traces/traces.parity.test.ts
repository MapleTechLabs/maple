// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/traces` state's HTML is held to the baseline the Foldkit page drew before it was
// removed (`__parity__/<state>.html`). The next page loading is a scene test: a server render
// cannot start a load.
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { localTracesFixtureLayer, type TracesFixtureAnswers, tracesProps } from "./fixtures"
import { LocalTracesPageNoDeps } from "./LocalTracesPage"
import { FIXTURE_SHORT_PAGE } from "./traces-data"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }
const SHORT = { page: { value: FIXTURE_SHORT_PAGE } }
const EMPTY = { page: { value: [] } }

type State = Readonly<{
	name: string
	search?: string
	answers: TracesFixtureAnswers
	tracesPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", answers: { page: "never", facets: "never" } },
	{ name: "loaded", answers: {} },
	{ name: "short", answers: { ...SHORT, facets: "never" } },
	{
		name: "filtered",
		search: "service=web&errors=1&method=GET&status=500&env=production&minDur=50&maxDur=2000&q=cart",
		answers: SHORT,
	},
	{ name: "span-scope", search: "scope=spans&service=checkout&span=charge%20card", answers: SHORT },
	{ name: "span-scope-search", search: "scope=spans&q=charge", answers: SHORT },
	{ name: "empty", answers: EMPTY },
	{ name: "empty-filtered", search: "service=nope", answers: EMPTY },
	{ name: "no-traces", answers: EMPTY, tracesPresence: { status: "absent", lastSeenMs: null } },
	{ name: "failed", answers: { page: FAILURE, facets: FAILURE } },
]

describe("local traces parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalTracesPageNoDeps,
			tracesProps(state.search ?? "", state.tracesPresence),
			localTracesFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
