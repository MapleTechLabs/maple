// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import type { LoadFailure } from "@maple/views/data/load-failure"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { componentHtml, effectUiHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option, Result } from "effect"
import { AsyncData } from "foldkit"
import { beforeAll, describe, expect, it } from "vitest"
import { foldkitHtml } from "@maple/views/parity/render"
import { view as analystView } from "../../../page/overview/analyst/view"
import type { Message as AnalystMessage } from "../../../page/overview/analyst/message"
import { ANALYST_CONTEXT, analystHomeModel, STATES } from "../../../lab/analyst-home-fixture"
import { environmentFilter, type FacetsState } from "./derive"
import { DEFAULT_HINT } from "./data"
import { OVERVIEW_NOW, OVERVIEW_TIME_ZONE } from "./fixture-data"
import { type Answer, OPERATOR_STATES, overviewFixtureLayer, overviewFixtureProps } from "./fixtures"
import { MetricsGrid } from "./Metrics"
import { OperatorOverviewNoDeps } from "./OperatorOverview"
import * as Chart from "@maple/views/charts/chart"

const operatorHtml = (state: (typeof OPERATOR_STATES)[number]) =>
	componentHtml(
		OperatorOverviewNoDeps,
		overviewFixtureProps("org_parity", state[1], state[2]),
		overviewFixtureLayer(state[2]),
	)

/** An answer as the page's slot holds it: none yet is `Loading`. */
const slot = <A>(answer: Answer<A> | undefined): AsyncData.AsyncData<A, LoadFailure> =>
	answer === null || answer === undefined
		? AsyncData.Loading()
		: Result.match(answer, {
				onSuccess: (data) => AsyncData.Success({ data }),
				onFailure: (error) => AsyncData.Failure({ error }),
			})

// The setup card colours its snippets once the highlighter loads; every state waits for it.
beforeAll(() => Effect.runPromise(awaitHighlighter))

const GRID_STATES = [
	"loaded",
	"sampled",
	"sampled-refinement-failed",
	"empty-present",
	"empty-never",
	"cards-failed",
]

describe("overview page parity", () => {
	it.each(OPERATOR_STATES)("draws %s", async (...state) => {
		await expect(await operatorHtml(state)).toMatchFileSnapshot(`__parity__/${state[0]}.html`)
	})

	// The page states draw their cards before the theme and chart runtime are in; these draw the charts.
	it.each(GRID_STATES)("draws the metrics grid %s with the charts ready", async (name) => {
		const found = Arr.findFirst(OPERATOR_STATES, ([state]) => state === name)
		if (Option.isNone(found)) return expect.unreachable(name)
		const [, search, answers] = found.value
		const facetsState: FacetsState = {
			search,
			hint: DEFAULT_HINT,
			facets: AsyncData.map(slot(answers.facets), (facets) => facets),
		}
		const charts = {
			throughput: Chart.init(),
			"error-rate": Chart.init(),
			latency: Chart.init(),
			"log-volume": Chart.init(),
		}
		await expect(
			await effectUiHtml((h) =>
				MetricsGrid(h, {
					data: {
						overviewSeries: slot(answers.series),
						logSeries: slot(answers.logs),
						refinement: slot(answers.refinement),
						presence:
							answers.presence === null || answers.presence === undefined
								? AsyncData.Loading()
								: AsyncData.Success({ data: answers.presence }),
					},
					charts,
					context: {
						colors: {},
						isChartReady: true,
						timeZone: OVERVIEW_TIME_ZONE,
						nowMs: OVERVIEW_NOW,
						useRefinement: environmentFilter(facetsState) === undefined,
						pageFailureKeys: "",
					},
					handlers: { onRetry: () => null, onChart: () => null, onLinkedCursor: () => null },
				}),
			),
		).toMatchFileSnapshot(`__parity__/grid-${name}.html`)
	})

	it.each(STATES)("draws the analyst page %s", async (state) => {
		await expect(
			await foldkitHtml<AnalystMessage>((h) =>
				analystView(analystHomeModel(state), { context: ANALYST_CONTEXT }, h),
			),
		).toMatchFileSnapshot(`__parity__/analyst-${state}.html`)
	})
})
