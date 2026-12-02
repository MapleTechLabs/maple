// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/traces/$traceId` state's HTML is held to the baseline the Foldkit page drew before it was
// removed (`__parity__/detail-<state>.html`, written while it still rendered). Three baselines were
// updated to the native page, for one reason:
// - `waterfall`, `waterfall-span-selected`, `flow`: Foldkit drew them after routing from the Timeline
//   tab, which left the tab strip's roving focus on Timeline; a direct entry puts it on the selected
//   tab (the Foldkit page did the same on a direct entry). Only `tabindex` and the roving marker moved.
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import type { TraceSearch } from "../../../route/search"
import {
	FIXTURE_DB,
	FIXTURE_FAILURE,
	FIXTURE_TRACE_DATA,
	type TraceFixture,
	traceFixtureLayer,
	traceFixtureProps,
} from "./fixtures"
import { TracePageNoDeps } from "./TracePage"

type State = Readonly<{ name: string; search?: typeof TraceSearch.Type; id?: string; fixture: TraceFixture }>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", fixture: { hierarchy: "never" } },
	{ name: "not-a-trace-id", id: "  ", fixture: {} },
	{ name: "failed", fixture: { hierarchy: { fail: FIXTURE_FAILURE } } },
	{
		name: "not-found",
		fixture: { hierarchy: { ok: { ...FIXTURE_TRACE_DATA, spans: [], rootSpans: [] } } },
	},
	{ name: "timeline", fixture: {} },
	{ name: "waterfall", search: { view: "waterfall" }, fixture: {} },
	{
		name: "waterfall-span-selected",
		search: { view: "waterfall", spanId: FIXTURE_DB.spanId },
		fixture: {},
	},
	{ name: "timeline-span-selected", search: { view: "timeline", spanId: FIXTURE_DB.spanId }, fixture: {} },
	{ name: "flow", search: { view: "flow" }, fixture: {} },
]

// Highlighted code is drawn once the highlighter loaded, as the baselines were.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("trace page parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			TracePageNoDeps,
			traceFixtureProps(state.search ?? {}, state.id),
			traceFixtureLayer(state.fixture),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/detail-${state.name}.html`)
	})
})
