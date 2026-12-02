// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Order } from "effect"
import { defineNativePage } from "../../native/island"
import { analyticsPageSpec } from "../../native/pages/analytics"
import { AnalyticsPageNoDeps } from "../../native/pages/analytics/AnalyticsPage"
import { analyticsIslandLayers } from "../../native/pages/analytics/fixtures"
import type { Search } from "../../native/pages/analytics/reads"
import type { SearchMetrics } from "../../native/pages/analytics/search-metrics"
import type { AnalyticsSlot } from "../../native/queries/analytics"
import { AppRoute } from "../../route"
import {
	OVERVIEW_BREAKDOWNS,
	OVERVIEW_PAGES,
	OVERVIEW_PAGEVIEWS,
	OVERVIEW_SUMMARY,
	OVERVIEW_TIMESERIES,
	SEARCH_EVENTS,
	SEARCH_LANDING,
	SEARCH_NOW_MS,
	SEARCH_OVERVIEW,
	SEARCH_QUERIES,
	SEARCH_STATUS,
	SEARCH_TIMESERIES,
	SEARCH_WINDOW,
} from "../analytics-search-fixture"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/analytics-search?item=<state>&data=worst`: web analytics' Search tab (Effect UI) inside the
// real shell over a young site's Search Console data. Sorting and the tiles work: each read is
// answered from its args. `overview` and `overview-connected` open the Overview tab.

const ITEMS = [
	"populated",
	"conversions",
	"history",
	"loading",
	"empty",
	"error",
	"partial",
	"recent",
	"importing",
	"disconnected",
	"revoked",
	"unpicked",
	"overview",
	"overview-connected",
] as const
type Item = (typeof ITEMS)[number]

const isOverview = (item: Item): boolean => item === "overview" || item === "overview-connected"

const searchOf = (item: Item): Search =>
	isOverview(item)
		? { timePreset: "1mo" }
		: item === "conversions"
			? { tab: "search", timePreset: "1mo", eventName: "signup_completed" }
			: { tab: "search", timePreset: item === "recent" ? "24h" : "1mo" }

const statusOf = (item: Item) => {
	const [first, ...rest] = SEARCH_STATUS.sites
	if (item === "disconnected" || item === "overview")
		return { ...SEARCH_STATUS, connected: false, sites: [] }
	if (item === "revoked") return { ...SEARCH_STATUS, revoked: true }
	if (item === "unpicked")
		return {
			...SEARCH_STATUS,
			sites: Arr.map(SEARCH_STATUS.sites, (site) => ({ ...site, enabled: false })),
		}
	if (first === undefined) return SEARCH_STATUS
	if (item === "importing")
		return { ...SEARCH_STATUS, sites: [{ ...first, watermarkDate: null, backfillDate: null }, ...rest] }
	if (item === "history")
		return { ...SEARCH_STATUS, sites: [{ ...first, backfillDate: "2026-10-20" }, ...rest] }
	return SEARCH_STATUS
}

const METRIC_KEYS = ["clicks", "impressions", "ctr", "position"] as const

/** The warehouse's order for a read's `sortBy`/`sortDir`: the metric, then the busier row. */
const ordered = <Row extends SearchMetrics>(
	rows: ReadonlyArray<Row>,
	args: Readonly<Record<string, unknown>>,
) => {
	const key = Option.getOrElse(
		Arr.findFirst(METRIC_KEYS, (candidate) => candidate === args["sortBy"]),
		(): (typeof METRIC_KEYS)[number] => "clicks",
	)
	const byKey = Order.mapInput(Order.Number, (row: Row) => row[key])
	return Arr.sort(
		rows,
		Order.combineAll([
			args["sortDir"] === "asc" ? byKey : Order.flip(byKey),
			Order.flip(Order.mapInput(Order.Number, (row: Row) => row.impressions)),
		]),
	)
}

const failure = (data: LabData): LoadFailure =>
	toLoadFailure(
		data === "worst"
			? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/query-engine/search-console"
			: "The warehouse did not answer in time",
	)

const OVERVIEW_ANSWERS = new Map<AnalyticsSlot, unknown>([
	["breakdowns", OVERVIEW_BREAKDOWNS],
	["events", SEARCH_EVENTS],
	["summary", OVERVIEW_SUMMARY],
	["mix", OVERVIEW_SUMMARY],
	["previousSummary", OVERVIEW_SUMMARY],
	["timeseries", OVERVIEW_TIMESERIES],
	["pageviews", OVERVIEW_PAGEVIEWS],
	["previousPageviews", OVERVIEW_PAGEVIEWS],
	["pages", OVERVIEW_PAGES],
])

const EMPTY_OVERVIEW = {
	clicks: 0,
	impressions: 0,
	ctr: 0,
	position: 0,
	previous: { clicks: 0, impressions: 0, ctr: 0, position: 0 },
}

/** What the API would answer a read with; `Effect.never` leaves it waiting. */
const answerOf =
	(item: Item, data: LabData) =>
	(slot: AnalyticsSlot, args: Readonly<Record<string, unknown>>): Effect.Effect<unknown, LoadFailure> => {
		if (slot === "searchStatus") return Effect.succeed(statusOf(item))
		if (isOverview(item)) {
			const answer = OVERVIEW_ANSWERS.get(slot)
			return answer === undefined ? Effect.never : Effect.succeed(answer)
		}
		if (slot === "breakdowns")
			return Effect.succeed({ ...OVERVIEW_BREAKDOWNS, referrerHosts: [], hosts: [] })
		if (slot === "events") return Effect.succeed(SEARCH_EVENTS)
		if (item === "loading") return Effect.never
		if (item === "error" || (item === "partial" && slot !== "searchLanding"))
			return Effect.fail(failure(data))
		const isEmpty = item === "empty" || item === "recent"
		switch (slot) {
			case "searchOverview":
				return Effect.succeed(isEmpty ? EMPTY_OVERVIEW : SEARCH_OVERVIEW)
			case "searchTimeseries":
				return Effect.succeed(isEmpty ? [] : SEARCH_TIMESERIES)
			case "searchQueries":
				return Effect.succeed(isEmpty ? [] : ordered(SEARCH_QUERIES, args))
			case "searchLanding":
				return Effect.succeed(
					isEmpty
						? []
						: Arr.map(ordered(SEARCH_LANDING, args), (row) => ({
								...row,
								conversions:
									args["conversionEvent"] === undefined
										? null
										: Math.round(row.sessions * 0.06),
							})),
				)
			default:
				return Effect.never
		}
	}

export const lab = nativeShellLab("Web analytics: Search", {
	path: "/lab/analytics-search",
	items: ITEMS,
	route: AppRoute.Analytics({ search: {} }),
	orgId: "org_lab_search",
	page: (item, data) =>
		defineNativePage(
			"Analytics",
			AnalyticsPageNoDeps.pipe(
				Component.provide(
					analyticsIslandLayers({
						answer: answerOf(item, data),
						presence: Effect.succeed({
							sessions: { status: "present", lastSeenMs: SEARCH_NOW_MS },
						}),
						window: { ...SEARCH_WINDOW, nowMs: SEARCH_NOW_MS },
					}),
				),
			),
			{ ...analyticsPageSpec, props: (_route, envelope) => ({ search: searchOf(item), ...envelope }) },
		),
})
