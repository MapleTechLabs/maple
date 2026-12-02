// The states the web analytics page is held to: a search, the presence read, each read's answer and
// what the user picked on the page.
import type { SearchConsoleSortKey } from "@maple/domain/http"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Array as Arr, Option } from "effect"
import type { AnalyticsSearch } from "../../../route/search"
import {
	ABSENT,
	AI_CRAWLERS,
	AI_REFERRALS,
	BOT_MIX,
	BREAKDOWNS,
	EMPTY_AI_CRAWLERS,
	EMPTY_SEARCH_OVERVIEW,
	EVENTS,
	LIVE,
	NOT_CONNECTED,
	PAGES,
	PAGEVIEWS,
	PRESENT,
	PREVIOUS_AI_REFERRALS,
	PREVIOUS_PAGEVIEWS,
	PREVIOUS_SUMMARY,
	SEARCH_LANDING,
	SEARCH_OVERVIEW,
	SEARCH_QUERIES,
	SEARCH_TIMESERIES,
	SUMMARY,
	searchSite,
	searchStatus,
	TIMESERIES,
	TRACE_SAMPLES,
} from "./fixture-data"

type Search = typeof AnalyticsSearch.Type

/** Every read of the page, by the Foldkit Model's slot name. */
export type Slot =
	| "breakdowns"
	| "events"
	| "live"
	| "summary"
	| "mix"
	| "timeseries"
	| "pageviews"
	| "pages"
	| "previousSummary"
	| "previousPageviews"
	| "aiReferrals"
	| "previousAiReferrals"
	| "aiCrawlers"
	| "traceSamples"
	| "searchStatus"
	| "searchOverview"
	| "searchTimeseries"
	| "searchQueries"
	| "searchLanding"

/** A read's answer: its value, or `"failed"`. A slot left out is still loading. */
export type ParityAnswers = ReadonlyArray<readonly [Slot, unknown]>

/** What the user picked on the page: the strip's tile, the Search tab's tile. */
export type ParityLocal = Readonly<{ pickedMetric?: string; searchMetric?: SearchConsoleSortKey }>

export type ParityState = readonly [
	name: string,
	search: Search,
	presence: SignalPresences | "loading",
	answers: ParityAnswers,
	local: ParityLocal,
]

const RAIL: ParityAnswers = [
	["breakdowns", BREAKDOWNS],
	["events", EVENTS],
	["live", LIVE],
]

const OVERVIEW: ParityAnswers = [
	["searchStatus", NOT_CONNECTED],
	...RAIL,
	["summary", SUMMARY],
	["mix", SUMMARY],
	["timeseries", TIMESERIES],
	["pageviews", PAGEVIEWS],
	["pages", PAGES],
	["previousSummary", PREVIOUS_SUMMARY],
	["previousPageviews", PREVIOUS_PAGEVIEWS],
]

const without = (answers: ParityAnswers, slots: ReadonlyArray<Slot>): ParityAnswers =>
	Arr.filter(answers, ([slot]) => !Arr.contains(slots, slot))

/** `answers` with each named slot's answer replaced. */
const replaced = (answers: ParityAnswers, patch: ReadonlyArray<readonly [Slot, unknown]>): ParityAnswers =>
	Arr.map(answers, ([name, answer]) => [
		name,
		Option.match(
			Arr.findFirst(patch, ([slot]) => slot === name),
			{ onNone: () => answer, onSome: ([, value]) => value },
		),
	])

const AI: ParityAnswers = [
	...RAIL,
	["aiReferrals", AI_REFERRALS],
	["previousAiReferrals", PREVIOUS_AI_REFERRALS],
	["aiCrawlers", AI_CRAWLERS],
	["summary", SUMMARY],
]

const SEARCH: ParityAnswers = [
	["searchStatus", searchStatus()],
	...RAIL,
	["searchOverview", SEARCH_OVERVIEW],
	["searchTimeseries", SEARCH_TIMESERIES],
	["searchQueries", SEARCH_QUERIES],
	["searchLanding", SEARCH_LANDING],
]

const EMPTY_BREAKDOWNS = {
	...BREAKDOWNS,
	referrerHosts: [],
	countries: [],
	deviceTypes: [],
	browsers: [],
	operatingSystems: [],
	languages: [],
	utmSources: [],
	utmMediums: [],
	entryPaths: [],
	exitPaths: [],
	hosts: [],
}

const statusWith = (status: unknown): ParityAnswers => [["searchStatus", status], ...RAIL]

export const PARITY_STATES: ReadonlyArray<ParityState> = [
	["overview-loading", {}, "loading", [], {}],
	["overview-loaded", {}, PRESENT, OVERVIEW, {}],
	["overview-presence-loading", {}, "loading", OVERVIEW, {}],
	["overview-google-imported", {}, PRESENT, replaced(OVERVIEW, [["searchStatus", searchStatus()]]), {}],
	["overview-filtered", { country: "US", host: "shop.acme.test" }, PRESENT, OVERVIEW, {}],
	["overview-event", { eventName: "signup" }, PRESENT, [...OVERVIEW, ["traceSamples", TRACE_SAMPLES]], {}],
	["overview-bots", {}, PRESENT, replaced(OVERVIEW, [["mix", BOT_MIX]]), {}],
	["overview-all-traffic", { traffic: "all" }, PRESENT, without(OVERVIEW, ["mix"]), {}],
	[
		"overview-shared-failure",
		{},
		PRESENT,
		replaced(OVERVIEW, [
			["summary", "failed"],
			["breakdowns", "failed"],
		]),
		{},
	],
	["overview-summary-failed", {}, PRESENT, replaced(OVERVIEW, [["summary", "failed"]]), {}],
	[
		"overview-empty",
		{},
		PRESENT,
		replaced(OVERVIEW, [
			["breakdowns", EMPTY_BREAKDOWNS],
			["events", []],
			["pages", []],
		]),
		{},
	],
	["overview-absent", {}, ABSENT, RAIL, {}],
	["overview-absent-filtered", { country: "US" }, ABSENT, OVERVIEW, {}],
	["overview-picked-metric", {}, PRESENT, OVERVIEW, { pickedMetric: "pageViews" }],
	["ai-loading", { tab: "ai" }, PRESENT, [], {}],
	["ai-loaded", { tab: "ai" }, PRESENT, AI, {}],
	[
		"ai-empty",
		{ tab: "ai" },
		PRESENT,
		replaced(AI, [
			["aiReferrals", []],
			["previousAiReferrals", []],
			["aiCrawlers", EMPTY_AI_CRAWLERS],
		]),
		{},
	],
	[
		"ai-failed",
		{ tab: "ai" },
		PRESENT,
		replaced(AI, [
			["aiCrawlers", "failed"],
			["aiReferrals", "failed"],
		]),
		{},
	],
	["search-loading", { tab: "search" }, PRESENT, RAIL, {}],
	["search-not-connected", { tab: "search" }, PRESENT, statusWith(NOT_CONNECTED), {}],
	["search-revoked", { tab: "search" }, PRESENT, statusWith(searchStatus({ revoked: true })), {}],
	[
		"search-importing",
		{ tab: "search" },
		PRESENT,
		statusWith(searchStatus({ sites: [searchSite({ watermarkDate: null })] })),
		{},
	],
	[
		"search-import-failed",
		{ tab: "search" },
		PRESENT,
		statusWith(
			searchStatus({ sites: [searchSite({ watermarkDate: null, lastError: "Permission denied" })] }),
		),
		{},
	],
	["search-status-failed", { tab: "search" }, PRESENT, statusWith("failed"), {}],
	["search-reads-loading", { tab: "search" }, PRESENT, statusWith(searchStatus()), {}],
	["search-loaded", { tab: "search" }, PRESENT, SEARCH, {}],
	[
		"search-empty-window",
		{ tab: "search" },
		PRESENT,
		replaced(SEARCH, [
			["searchOverview", EMPTY_SEARCH_OVERVIEW],
			["searchTimeseries", []],
			["searchQueries", []],
			["searchLanding", []],
		]),
		{},
	],
	[
		"search-overview-failed",
		{ tab: "search" },
		PRESENT,
		replaced(SEARCH, [["searchOverview", "failed"]]),
		{},
	],
	["search-events-failed", { tab: "search" }, PRESENT, replaced(SEARCH, [["events", "failed"]]), {}],
	["search-event", { tab: "search", eventName: "signup" }, PRESENT, SEARCH, {}],
	["search-picked-metric", { tab: "search" }, PRESENT, SEARCH, { searchMetric: "impressions" }],
]
