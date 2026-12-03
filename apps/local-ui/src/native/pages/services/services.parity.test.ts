// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/services` state's HTML is held to the baseline the Foldkit page drew before it was
// removed (`__parity__/<state>.html`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { localServicesFixtureLayer, servicesProps, type ServicesFixtureAnswers } from "./fixtures"
import { LocalServicesPageNoDeps } from "./LocalServicesPage"
import { FIXTURE_CATALOG } from "./services-data"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }
const EMPTY = { catalog: { value: [] } }

type State = Readonly<{
	name: string
	search?: string
	answers: ServicesFixtureAnswers
	tracesPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", answers: { catalog: "never" } },
	{ name: "loaded", answers: {} },
	{
		name: "filtered",
		search: "env=production&ns=shop",
		answers: { catalog: { value: FIXTURE_CATALOG.slice(0, 2) }, unfiltered: { value: FIXTURE_CATALOG } },
	},
	{ name: "searched", search: "q=PAY", answers: {} },
	{ name: "empty", answers: EMPTY },
	{ name: "empty-filtered", search: "q=nope", answers: {} },
	{ name: "no-traces", answers: EMPTY, tracesPresence: { status: "absent", lastSeenMs: null } },
	{ name: "failed", answers: { catalog: FAILURE } },
]

describe("local services parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalServicesPageNoDeps,
			servicesProps(state.search ?? "", state.tracesPresence),
			localServicesFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
