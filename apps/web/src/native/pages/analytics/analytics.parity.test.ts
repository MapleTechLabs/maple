// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit web analytics page drew before it was
// removed (`__parity__/<state>.html`, written while both pages rendered the same markup).
// Intended difference: `overview-bots` wraps the bot notice's text in a `display: contents`
// Typography, since the design lint keeps type classes off a kit Panel; it draws the same.
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Option, Schema } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { describe, expect, it } from "vitest"
import {
	type AnalyticsSlot,
	GetAnalyticsAiCrawlers,
	GetAnalyticsAiReferrals,
	GetAnalyticsBreakdowns,
	GetAnalyticsLive,
	GetAnalyticsSummary,
	GetAnalyticsTimeseries,
	GetSearchConsoleOverview,
	GetSearchConsoleStatus,
	GetSearchConsoleTimeseries,
	ListAnalyticsEvents,
	ListAnalyticsPages,
	ListAnalyticsTraceSamples,
	ListSearchConsoleLanding,
	ListSearchConsoleQueries,
	GetAnalyticsPageviews,
} from "../../queries/analytics"
import { AnalyticsPageNoDeps } from "./AnalyticsPage"
import { FIXTURE_NOW, FIXTURE_WINDOW } from "./fixture-data"
import { analyticsFixtureLayer, analyticsFixtureProps } from "./fixtures"
import { AnalyticsMessage } from "./messages"
import { PageView } from "./PageView"
import { PARITY_STATES, type ParityAnswers, type ParityLocal, type ParityState } from "./parity-states"
import type { Model } from "./Parts"
import { filtersOf } from "./reads"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

const answerOf = (answers: ParityAnswers, slot: AnalyticsSlot) =>
	Option.map(
		Arr.findFirst(answers, ([name]) => name === slot),
		([, value]) => value,
	)

const nativeHtml = (search: ParityState[1], presence: ParityState[2], answers: ParityAnswers) =>
	componentHtml(
		AnalyticsPageNoDeps,
		analyticsFixtureProps("org_parity", search),
		analyticsFixtureLayer({
			answer: (slot) =>
				Option.match(answerOf(answers, slot), {
					onNone: () => Effect.never,
					onSome: (value) => (value === "failed" ? Effect.fail(failure) : Effect.succeed(value)),
				}),
			presence: presence === "loading" ? Effect.never : Effect.succeed(presence),
		}),
	)

/** A slot as the page shows it once its read settled: answered, failed, or still loading. */
const slotOf = <S extends Schema.Top & { readonly DecodingServices: never }>(
	answers: ParityAnswers,
	slot: AnalyticsSlot,
	schema: S,
) => ({
	key: null,
	data: Option.match(answerOf(answers, slot), {
		onNone: (): AsyncData.AsyncData<S["Type"], LoadFailure> => AsyncData.Loading(),
		onSome: (value) =>
			value === "failed"
				? AsyncData.Failure({ error: failure })
				: AsyncData.Success({ data: Schema.decodeUnknownSync(schema)(value) }),
	}),
})

/** A state with the user's picks set: drawn through the page's view, as a server render shows the page as it mounts. */
const localHtml = (
	search: ParityState[1],
	presence: ParityState[2],
	answers: ParityAnswers,
	local: ParityLocal,
) => {
	const mixIsSummary = filtersOf(search).traffic === "all"
	const model: Model = {
		search,
		window: { ...FIXTURE_WINDOW, nowMs: FIXTURE_NOW },
		nowMs: FIXTURE_NOW,
		breakdowns: slotOf(answers, "breakdowns", GetAnalyticsBreakdowns.success),
		events: slotOf(answers, "events", ListAnalyticsEvents.success),
		live: slotOf(answers, "live", GetAnalyticsLive.success),
		summary: slotOf(answers, "summary", GetAnalyticsSummary.success),
		mix: slotOf(answers, mixIsSummary ? "summary" : "mix", GetAnalyticsSummary.success),
		mixIsSummary,
		timeseries: slotOf(answers, "timeseries", GetAnalyticsTimeseries.success),
		pageviews: slotOf(answers, "pageviews", GetAnalyticsPageviews.success),
		pages: slotOf(answers, "pages", ListAnalyticsPages.success),
		previousSummary: slotOf(answers, "previousSummary", GetAnalyticsSummary.success),
		previousPageviews: slotOf(answers, "previousPageviews", GetAnalyticsPageviews.success),
		aiReferrals: slotOf(answers, "aiReferrals", GetAnalyticsAiReferrals.success),
		previousAiReferrals: slotOf(answers, "previousAiReferrals", GetAnalyticsAiReferrals.success),
		aiCrawlers: slotOf(answers, "aiCrawlers", GetAnalyticsAiCrawlers.success),
		traceSamples: slotOf(answers, "traceSamples", ListAnalyticsTraceSamples.success),
		searchStatus: slotOf(answers, "searchStatus", GetSearchConsoleStatus.success),
		searchOverview: slotOf(answers, "searchOverview", GetSearchConsoleOverview.success),
		searchTimeseries: slotOf(answers, "searchTimeseries", GetSearchConsoleTimeseries.success),
		searchQueries: slotOf(answers, "searchQueries", ListSearchConsoleQueries.success),
		searchLanding: slotOf(answers, "searchLanding", ListSearchConsoleLanding.success),
		searchSorts: {},
		searchMetric: local.searchMetric ?? null,
		presence: presence === "loading" ? AsyncData.Loading() : AsyncData.Success({ data: presence }),
		pickedMetric: local.pickedMetric ?? null,
		panels: {},
		expandedPanel: null,
		failedFavicons: [],
		filterSections: initFilterSections(),
		chart: Chart.init(),
		themeColors: {},
		isReloading: false,
	}
	return componentHtml(
		Html.component({
			name: "AnalyticsViewProbe",
			model: Schema.Struct({}),
			message: AnalyticsMessage,
		}).make({
			init: () => ({}),
			update: ($) => $.model,
			view: (h) => PageView(h, model, "UTC", false),
		}),
		{},
		Layer.empty,
	)
}

describe("web analytics parity", () => {
	it.each(PARITY_STATES)("draws %s", async (name, search, presence, answers, local) => {
		const isLocal = local.pickedMetric !== undefined || local.searchMetric !== undefined
		const html = await (isLocal
			? localHtml(search, presence, answers, local)
			: nativeHtml(search, presence, answers))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
