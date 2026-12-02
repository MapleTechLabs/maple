// Baselines: the Foldkit Local trace detail page's HTML per state, written while it still renders.
// The span panel's reads stay in flight (the panel's own states are the kit's baselines).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { FIXTURE_TRACE_ID, RICH_TRACE, SMALL_TRACE, spanIdOf } from "@maple/views/fixtures/trace-fixture"
import type { TraceData } from "@maple/views/traces/trace-data"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/trace-detail/message"
import type { Model } from "../../../page/trace-detail/model"
import { init, update } from "../../../page/trace-detail/update"
import { view } from "../../../page/trace-detail/view"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type State = Readonly<{
	name: string
	search?: string
	canGoBack?: boolean
	trace: "pending" | "failed" | Readonly<{ value: Option.Option<TraceData> }>
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", trace: "pending" },
	{ name: "failed", trace: "failed" },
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

const settled = (state: State) => {
	const context = testContext(`/traces/${FIXTURE_TRACE_ID}`, state.search ?? "", {
		canGoBack: state.canGoBack ?? false,
	})
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const opened = init(page, FIXTURE_TRACE_ID).model
	const key = opened.trace.key ?? ""
	const loaded = Arr.reduce(
		state.trace === "pending"
			? []
			: state.trace === "failed"
				? [Message.FailedFetchTrace({ key, failure: FAILURE })]
				: [Message.SucceededFetchTrace({ key, trace: state.trace.value, fetchedAtMs: TEST_NOW_MS })],
		opened,
		step,
	)
	return { model: loaded, context }
}

describe("local trace detail baselines", () => {
	it.each(STATES)("$name", async (state) => {
		const { model, context } = settled(state)
		await expect(await foldkitPageHtml(view, model, context)).toMatchFileSnapshot(
			`__parity__/${state.name}.html`,
		)
	})
})
