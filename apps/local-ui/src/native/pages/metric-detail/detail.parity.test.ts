// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each Local `/metrics/<name>` state's HTML is held to the baseline the Foldkit page drew before
// it was removed (`__parity__/<state>.html`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { FIXTURE_COUNTER, FIXTURE_GAUGE, FIXTURE_HISTOGRAM } from "./detail-data"
import { type DetailFixtureAnswers, detailProps, localMetricDetailFixtureLayer } from "./fixtures"
import { LocalMetricDetailPageNoDeps } from "./LocalMetricDetailPage"

const FAILURE = { fail: toLoadFailure(new Error("chDB is not running")) }

type State = Readonly<{
	name: string
	metricName?: string
	search?: string
	canGoBack?: boolean
	answers: DetailFixtureAnswers
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", answers: { entry: "never" } },
	{ name: "loaded", answers: {} },
	{
		name: "counter",
		metricName: FIXTURE_COUNTER.metricName,
		canGoBack: true,
		answers: { entry: { value: FIXTURE_COUNTER } },
	},
	{
		name: "histogram",
		metricName: FIXTURE_HISTOGRAM.metricName,
		answers: { entry: { value: FIXTURE_HISTOGRAM } },
	},
	{ name: "dependents-loading", answers: { series: "never", breakdown: "never" } },
	{ name: "dependents-failed", answers: { series: FAILURE, breakdown: FAILURE } },
	{ name: "no-datapoints", answers: { series: { value: [] }, breakdown: { value: [] } } },
	{ name: "not-found", answers: { entry: { value: null } } },
	{ name: "not-found-widest", search: "range=30d", answers: { entry: { value: null } } },
	{ name: "failed", answers: { entry: FAILURE } },
]

describe("local metric detail parity", () => {
	it.each(STATES)("$name", async (state) => {
		const html = await componentHtml(
			LocalMetricDetailPageNoDeps,
			detailProps(state.metricName ?? FIXTURE_GAUGE.metricName, state.search ?? "", {
				canGoBack: state.canGoBack ?? false,
			}),
			localMetricDetailFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
