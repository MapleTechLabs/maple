// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/traces/<id>` state's HTML is held to the baseline the Foldkit page drew before it
// was removed (`__parity__/<state>.html`). The span panel's reads stay in flight.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { RICH_TRACE, SMALL_TRACE, spanIdOf } from "@maple/views/fixtures/trace-fixture"
import { componentHtml } from "@maple/views/parity/render"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { detailProps, localTraceDetailFixtureLayer, type TraceAnswer } from "./fixtures"
import { LocalTraceDetailPageNoDeps } from "./LocalTraceDetailPage"

type State = Readonly<{ name: string; search?: string; canGoBack?: boolean; trace: TraceAnswer }>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", trace: "never" },
	{ name: "failed", trace: { fail: toLoadFailure(new Error("chDB is not running")) } },
	{ name: "not-found", trace: { value: Option.none() } },
	{ name: "timeline", trace: { value: Option.some(RICH_TRACE) }, canGoBack: true },
	{ name: "waterfall", search: "view=waterfall", trace: { value: Option.some(SMALL_TRACE) } },
	{ name: "flow", search: "view=flow", trace: { value: Option.some(SMALL_TRACE) } },
	{
		name: "span-selected",
		search: `view=waterfall&spanId=${spanIdOf("a")}`,
		trace: { value: Option.some(SMALL_TRACE) },
	},
]

describe("local trace detail parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalTraceDetailPageNoDeps,
			detailProps(state.search ?? "", { canGoBack: state.canGoBack ?? false }),
			localTraceDetailFixtureLayer(state.trace),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
