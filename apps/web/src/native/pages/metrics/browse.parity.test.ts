// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit /metrics page drew
// (`__parity__/browse-<state>.html`, from `metrics.baseline.test.ts`).
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Array as Arr, Effect, Result, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { MetricsSearch } from "../../../route/search"
import { CATALOG, fixtureSparklines, MANY, metricRow, SUMMARY } from "./fixture-data"
import { METRICS_NOW, METRICS_WINDOW, metricsBrowseFixtureLayer, metricsBrowseFixtureProps } from "./fixtures"
import type { MetricRow } from "../../../page/metrics/shared"
import { MetricsBrowsePageNoDeps } from "./MetricsBrowsePage"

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

/**
 * The header's Views control, cut from the baseline: its Effect UI port belongs to the saved-views
 * lane, and this page draws nothing in its place until it lands.
 */
const VIEWS_CONTROL =
	/<div class="contents"><div class="contents"><button aria-expanded="false" aria-haspopup="menu"[^>]*>(?:(?!<\/button>).)*<\/button><\/div><\/div>/

/** The Foldkit page's HTML per state, as `metrics.baseline.test.ts` wrote it. */
const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/browse-*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

const baseline = (state: string) =>
	Str.replace(VIEWS_CONTROL, "")(BASELINES[`./__parity__/browse-${state}.html`] ?? "")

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

describe("metrics browse parity", () => {
	it.each(STATES)("%s matches the Foldkit page", async (state, search, answers) => {
		const [want, got] = await Promise.all([Promise.resolve(baseline(state)), nativeHtml(search, answers)])
		expect(firstDifference(want, got)).toBeNull()
	})
})
