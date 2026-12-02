// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/services/<name>` state's HTML is held to the baseline the Foldkit page drew before
// it was removed (`__parity__/<state>.html`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { FIXTURE_PROFILE } from "./detail-data"
import { type DetailFixtureAnswers, detailProps, localServiceDetailFixtureLayer } from "./fixtures"
import { LocalServiceDetailPageNoDeps } from "./LocalServiceDetailPage"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }
const QUIET = { overview: { value: null }, operations: { value: [] }, golden: { value: [] } }

type State = Readonly<{ name: string; search?: string; canGoBack?: boolean; answers: DetailFixtureAnswers }>

const STATES: ReadonlyArray<State> = [
	{
		name: "loading",
		answers: { overview: "never", operations: "never", golden: "never", profile: "never" },
	},
	{ name: "loaded", canGoBack: true, answers: {} },
	{ name: "profile", answers: { profile: { value: FIXTURE_PROFILE } } },
	{ name: "sections-loading", answers: { operations: "never", golden: "never", profile: "never" } },
	{ name: "sections-failed", answers: { operations: FAILURE, golden: FAILURE, profile: FAILURE } },
	{ name: "no-operations", answers: { operations: { value: [] }, golden: { value: [] } } },
	{ name: "quiet", answers: QUIET },
	{
		name: "quiet-profile",
		search: "range=30d",
		answers: { ...QUIET, profile: { value: FIXTURE_PROFILE } },
	},
	{
		name: "failed",
		answers: { overview: FAILURE, operations: FAILURE, golden: FAILURE, profile: FAILURE },
	},
]

describe("local service detail parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalServiceDetailPageNoDeps,
			detailProps(state.search ?? "", { canGoBack: state.canGoBack ?? false }),
			localServiceDetailFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
