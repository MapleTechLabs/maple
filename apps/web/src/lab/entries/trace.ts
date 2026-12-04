// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { defineNativePage } from "../../native/island"
import {
	FIXTURE_DB,
	FIXTURE_FAILURE,
	FIXTURE_TRACE,
	FIXTURE_TRACE_DATA,
	type TraceFixture,
	traceIslandLayers,
} from "../../native/pages/traces/fixtures"
import { tracePageSpec } from "../../native/pages/traces/trace"
import { TracePageNoDeps } from "../../native/pages/traces/TracePage"
import { AppRoute } from "../../route"
import type { TraceSearch } from "../../route/search"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"
import { RICH_TRACE } from "@maple/views/fixtures/trace-fixture"

// `/lab/trace?item=<state>`: one trace's page (Effect UI) inside the real shell, over fixtures.

const ITEMS = [
	"timeline",
	"waterfall",
	"flow",
	"span-selected",
	"loading",
	"failed",
	"not-found",
	"invalid-id",
] as const
type Item = (typeof ITEMS)[number]

type State = Readonly<{ search: typeof TraceSearch.Type; id: string; fixture: TraceFixture }>

const LINKED: TraceFixture = { logsCount: { ok: 12 }, replay: { ok: "session-1" }, productEvents: { ok: [] } }

const stateOf = (item: Item, _data: LabData): State => {
	switch (item) {
		case "timeline":
			return { search: {}, id: FIXTURE_TRACE, fixture: LINKED }
		case "waterfall":
			return { search: { view: "waterfall" }, id: FIXTURE_TRACE, fixture: LINKED }
		case "flow":
			return { search: { view: "flow" }, id: FIXTURE_TRACE, fixture: LINKED }
		case "span-selected":
			return {
				search: { view: "waterfall", spanId: FIXTURE_DB.spanId },
				id: FIXTURE_TRACE,
				fixture: LINKED,
			}
		case "loading":
			return { search: {}, id: FIXTURE_TRACE, fixture: { hierarchy: "never" } }
		case "failed":
			return { search: {}, id: FIXTURE_TRACE, fixture: { hierarchy: { fail: FIXTURE_FAILURE } } }
		case "not-found":
			return {
				search: {},
				id: FIXTURE_TRACE,
				fixture: { hierarchy: { ok: { ...FIXTURE_TRACE_DATA, spans: [], rootSpans: [] } } },
			}
		case "invalid-id":
			return { search: {}, id: "not-a-trace", fixture: {} }
	}
}

export const lab = nativeShellLab("Trace", {
	path: "/lab/trace",
	items: ITEMS,
	route: AppRoute.Trace({ traceId: FIXTURE_TRACE, search: {} }),
	orgId: "org_lab_trace",
	page: (item, data) => {
		const state = stateOf(item, data)
		// The worst case: every kind of row the waterfall draws, twelve levels deep.
		const fixture: TraceFixture =
			data === "worst" && state.fixture.hierarchy === undefined
				? { ...state.fixture, hierarchy: { ok: RICH_TRACE } }
				: state.fixture
		return defineNativePage(
			"TraceDetail",
			TracePageNoDeps.pipe(Component.provide([...traceIslandLayers(fixture)])),
			{
				...tracePageSpec,
				props: (_route, envelope) => ({ traceId: state.id, search: state.search, ...envelope }),
			},
		)
	},
})
