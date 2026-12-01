// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit /metrics page drew
// (`__parity__/browse-<state>.html`, from `metrics.baseline.test.ts`).
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Html } from "@effect/ui/html"
import { Array as Arr, Effect, Layer, Result, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { MetricsSearch } from "../../../route/search"
import { CATALOG, fixtureSparklines, MANY, metricRow, SUMMARY } from "./fixture-data"
import { METRICS_NOW, METRICS_WINDOW, metricsBrowseFixtureLayer, metricsBrowseFixtureProps } from "./fixtures"
import type { MetricRow } from "./shared"
import { MetricsBrowsePageNoDeps } from "./MetricsBrowsePage"
import { savedView } from "../../../page/kit/saved-views/test-views"
import {
	explorerOf,
	initSavedViews,
	SavedViewsMessage,
	SavedViewsModel,
	savedViewsStep,
	SavedViewsView,
} from "../../kit/SavedViews"
import { browseViewsExplorer } from "./saved-views"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is unreachable"))

type Answer<A> = Result.Result<A, LoadFailure> | null
const ok = <A>(value: A): Answer<A> => Result.succeed(value)
const failed: Answer<never> = Result.fail(failure)

/** A read answered as given, failed, or still out. */
const effectOf = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> =>
	answer === undefined || answer === null ? Effect.never : Effect.fromResult(answer)

type Answers = Readonly<{
	list?: Answer<ReadonlyArray<MetricRow>>
	summary?: Answer<typeof SUMMARY>
	/** The sparklines answered (with these types failing), or still out. */
	sparklines?: ReadonlyArray<string> | null
	presence?: "present" | "absent" | null
}>

const nativeHtml = (search: typeof MetricsSearch.Type, answers: Answers) =>
	componentHtml(
		MetricsBrowsePageNoDeps,
		metricsBrowseFixtureProps("org_parity", search),
		metricsBrowseFixtureLayer({
			list: () => effectOf(answers.list),
			summary: () => effectOf(answers.summary),
			sparklines: ({ metricType, metricNames }) =>
				answers.sparklines === undefined || answers.sparklines === null
					? Effect.never
					: Arr.contains(answers.sparklines, metricType)
						? Effect.fail(failure)
						: Effect.succeed(fixtureSparklines(metricNames)),
			presence: () =>
				answers.presence === undefined || answers.presence === null
					? Effect.never
					: Effect.succeed({
							metrics:
								answers.presence === "absent"
									? { status: "absent", lastSeenMs: null }
									: { status: "present", lastSeenMs: METRICS_NOW - 60_000 },
						}),
		}),
	)

/** The Foldkit page's HTML per state, as `metrics.baseline.test.ts` wrote it. */
const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/browse-*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

const baseline = (state: string) => BASELINES[`./__parity__/browse-${state}.html`] ?? ""

const LOADED: Answers = { list: ok(CATALOG), summary: ok(SUMMARY), sparklines: [], presence: "present" }

/** Each state the page draws from its URL and its reads alone. */
const STATES: ReadonlyArray<readonly [string, typeof MetricsSearch.Type, Answers]> = [
	["loading", {}, {}],
	["grid-loading-sparklines", {}, { ...LOADED, sparklines: null }],
	["grid-loaded", {}, LOADED],
	["grid-sparklines-failed", {}, { ...LOADED, sparklines: ["gauge"] }],
	["grid-load-more", {}, { ...LOADED, list: ok(MANY) }],
	["grid-filtered", { q: "http", type: "histogram" }, LOADED],
	["grid-failed", {}, { list: failed }],
	["empty-unknown-presence", {}, { list: ok([]) }],
	["never-received", {}, { list: ok([]), presence: "absent" }],
	["empty-filtered", { q: "nomatch" }, { ...LOADED, list: ok([]) }],
	["table-loading", { view: "table" }, {}],
	["table-loaded", { view: "table" }, LOADED],
	[
		"table-load-more",
		{ view: "table" },
		{ ...LOADED, list: ok(Arr.map(Arr.range(1, 101), (index) => metricRow(`m.${index}`, "gauge"))) },
	],
	["table-failed", { view: "table" }, { list: failed }],
	["table-empty", { view: "table" }, { ...LOADED, list: ok([]) }],
	["custom-range", { ...METRICS_WINDOW }, LOADED],
]

/** The Views control alone at a given Model, with the props the page gives it on `search`. */
const ViewsHost = Html.component({
	name: "MetricsViewsHost",
	props: Schema.Struct({ model: SavedViewsModel }),
	model: Schema.Struct({}),
	message: SavedViewsMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => SavedViewsView(h, viewsProps({ type: "sum" }), h.props.model),
})

const viewsProps = (search: typeof MetricsSearch.Type) => {
	const explorer = browseViewsExplorer([search])
	return { id: "metrics-views", ...explorer }
}

const COUNTERS = savedView("metrics", "0a", "Counters", { search: { type: "sum" } })

describe("metrics browse parity", () => {
	it.each(STATES)("%s matches the Foldkit page", async (state, search, answers) => {
		const [want, got] = await Promise.all([Promise.resolve(baseline(state)), nativeHtml(search, answers)])
		expect(firstDifference(want, got)).toBeNull()
	})

	// A static render runs no init Command, so the Views list (read by one) stays out: the page's
	// control is swapped for the control drawn with its list answered. The scene test below checks
	// the page hands the control this search.
	it("saved-view matches the Foldkit page", async () => {
		const listed = savedViewsStep(
			initSavedViews(),
			SavedViewsMessage.CompletedFetchViews({ revision: 0, result: Result.succeed([COUNTERS]) }),
			explorerOf(viewsProps({ type: "sum" })),
		).model
		const [page, loading, answered] = await Promise.all([
			nativeHtml({ type: "sum" }, LOADED),
			componentHtml(ViewsHost, { model: initSavedViews() }, Layer.empty),
			componentHtml(ViewsHost, { model: listed }, Layer.empty),
		])
		expect(Str.includes(loading)(page)).toBe(true)
		expect(firstDifference(baseline("saved-view"), Str.replace(loading, answered)(page))).toBeNull()
	})
})
