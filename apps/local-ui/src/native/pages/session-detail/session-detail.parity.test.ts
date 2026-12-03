// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/sessions/<id>` state's HTML is held to the baseline the Foldkit page drew before it
// was removed (`__parity__/<state>.html`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import {
	ACTIVE_DETAIL,
	type DetailFixtureAnswers,
	detailProps,
	localSessionDetailFixtureLayer,
} from "./detail-fixtures"
import { LocalSessionDetailPageNoDeps } from "./LocalSessionDetailPage"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }

const STATES: ReadonlyArray<Readonly<{ name: string; answers: DetailFixtureAnswers }>> = [
	{ name: "loading", answers: { detail: "never", transcript: "never", traces: "never" } },
	{ name: "failed", answers: { detail: FAILURE, transcript: "never" } },
	{ name: "not-found", answers: { detail: { value: null }, transcript: "never" } },
	{ name: "loaded", answers: {} },
	{ name: "parts-loading", answers: { transcript: "never", traces: "never" } },
	{ name: "transcript-failed", answers: { transcript: FAILURE, traces: FAILURE } },
	{ name: "active-empty", answers: { detail: { value: ACTIVE_DETAIL }, transcript: { value: [] } } },
]

describe("local session detail parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalSessionDetailPageNoDeps,
			detailProps(),
			localSessionDetailFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
