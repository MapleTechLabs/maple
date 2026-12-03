// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/metrics` state's HTML is held to the baseline the Foldkit page drew before it was
// removed (`__parity__/<state>.html`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { type MetricsFixtureAnswers, localMetricsFixtureLayer, metricsProps } from "./fixtures"
import { LocalMetricsPageNoDeps } from "./LocalMetricsPage"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }
const EMPTY = { list: { value: { entries: [], serviceFacets: [] } } }

type State = Readonly<{
	name: string
	search?: string
	answers: MetricsFixtureAnswers
	metricsPresence?: PresenceState
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", answers: { list: "never", summary: "never" } },
	{ name: "loaded", answers: {} },
	{ name: "sparklines-loading", answers: { sparklines: "never" } },
	{ name: "sparklines-failed", answers: { sparklines: FAILURE } },
	{ name: "filtered", search: "service=checkout&type=gauge&q=memory", answers: {} },
	{ name: "empty", answers: EMPTY },
	{ name: "empty-filtered", search: "service=nope", answers: {} },
	{ name: "no-metrics", answers: EMPTY, metricsPresence: { status: "absent", lastSeenMs: null } },
	{ name: "failed", answers: { list: FAILURE } },
]

describe("local metrics parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalMetricsPageNoDeps,
			metricsProps(state.search ?? "", state.metricsPresence),
			localMetricsFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
