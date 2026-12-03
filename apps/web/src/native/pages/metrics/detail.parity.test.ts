// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit metric page drew
// (`__parity__/detail-<state>.html`, written while that page still rendered).
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { MetricSearch } from "../../../route/search"
import {
	type MetricDetailAnswers,
	metricDetailFixtureLayer,
	metricDetailFixtureProps,
} from "./detail-fixtures"
import {
	ATTRIBUTE_KEYS,
	BREAKDOWN,
	DETAIL_NAME,
	detailRow,
	DISTRIBUTION,
	EXEMPLARS,
	HISTOGRAM_ROWS,
	TIMESERIES,
} from "./fixture-data"
import { type MetricDetailModel, seededMetricDetailPage } from "./MetricDetailPage"
import { METRICS_WINDOW } from "./fixtures"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is unreachable"))

/** The Foldkit page's HTML per state, as it drew them. */
const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/detail-*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

/**
 * Intended differences, each kept to its element:
 * - the where textarea is the shared `WhereField`, which says whether its suggestion list is open
 *   (`aria-expanded`); the Foldkit page's own editor left that out;
 * - the add-to-dashboard baseline froze the dialog on its first enter frame (`data-starting-style`);
 *   a server render draws it open and settled.
 */
const WHERE_EXPANDED = /<textarea aria-expanded="(?:true|false)" aria-label="Where clause/g
const STARTING_STYLE = / data-starting-style=""/g

const baseline = (state: string) =>
	Str.replace(STARTING_STYLE, "")(BASELINES[`./__parity__/detail-${state}.html`] ?? "")

const intended = (html: string) => Str.replace(WHERE_EXPANDED, '<textarea aria-label="Where clause')(html)

const ok =
	<A>(value: A) =>
	() =>
		Effect.succeed(value)

/** Every read answered. */
const ALL = (rows: MetricDetailAnswers["catalog"]): MetricDetailAnswers => ({
	catalog: rows,
	attributeKeys: ok(ATTRIBUTE_KEYS),
	timeseries: ok(TIMESERIES),
	breakdown: ok(BREAKDOWN),
	exemplars: ok(EXEMPLARS),
	distribution: ok(DISTRIBUTION),
})

const HISTOGRAM = ALL(ok(HISTOGRAM_ROWS))

type State = Readonly<{
	search?: typeof MetricSearch.Type
	answers: MetricDetailAnswers
	seed?: Partial<MetricDetailModel>
}>

const STATES: ReadonlyArray<readonly [string, State]> = [
	["loading", { answers: { catalog: () => Effect.never, charts: false } }],
	["failed", { answers: { catalog: () => Effect.fail(failure) } }],
	["no-data", { answers: { catalog: ok([]) } }],
	["content-loading", { answers: { catalog: ok(HISTOGRAM_ROWS) } }],
	["histogram", { answers: HISTOGRAM }],
	["sum", { answers: ALL(ok([detailRow("sum", { isMonotonic: true })])) }],
	["gauge", { answers: ALL(ok([detailRow("gauge", { metricUnit: "By" })])) }],
	[
		"chart-failed",
		{
			answers: {
				...HISTOGRAM,
				timeseries: () => Effect.fail(failure),
				breakdown: () => Effect.fail(failure),
			},
		},
	],
	["distribution", { search: { display: "distribution" }, answers: HISTOGRAM }],
	[
		"where",
		{
			search: { where: 'service.name = "checkout-api"', bd: "http.route", agg: "p95" },
			answers: HISTOGRAM,
		},
	],
	["where-typing", { answers: HISTOGRAM, seed: { whereInput: "http.route = " } }],
	[
		"add-to-dashboard",
		{
			answers: { ...HISTOGRAM, dashboards: [{ id: "d1", name: "Checkout", widgetCount: 3 }] },
			seed: { addToDashboard: { open: true, newName: "", busy: { _tag: "Idle" }, error: null } },
		},
	],
	["custom-range", { search: { ...METRICS_WINDOW }, answers: HISTOGRAM }],
]

describe("metric detail parity", () => {
	it.each(STATES)("%s matches the Foldkit page", async (state, { search = {}, answers, seed = {} }) => {
		const got = await componentHtml(
			seededMetricDetailPage(seed),
			metricDetailFixtureProps("org_parity", DETAIL_NAME, search),
			metricDetailFixtureLayer(answers),
		)
		expect(firstDifference(baseline(state), intended(got))).toBeNull()
	})
})
