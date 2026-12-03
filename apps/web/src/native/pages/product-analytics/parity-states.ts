// The states the product analytics page is held to: a search, each read's answer and the local edits.
import type { FunnelStep } from "@maple/query-model"
import { Array as Arr } from "effect"
import type { ProductAnalyticsSearch } from "../../../route/search"
import {
	ATTRIBUTE_KEYS,
	BREAKDOWNS,
	EVENTS,
	FUNNEL,
	FUNNEL_BY_PLAN,
	FUNNEL_BY_SOURCE,
	GROUP_PROPERTY_KEYS,
	PAGES,
	PATHS,
	PREVIOUS,
	PREVIOUS_FUNNEL,
	SIGNUP_TO_PAID,
	USER_PROPERTY_KEYS,
	WITHIN_SECONDS,
} from "./fixture-data"
import type { EventKindFilter, EventRow, FunnelRow } from "./rows"

type Search = typeof ProductAnalyticsSearch.Type

/** Every read of the page, by the Foldkit Model's slot name. */
export type Slot =
	| "breakdowns"
	| "events"
	| "previousEvents"
	| "funnel"
	| "previousFunnel"
	| "funnelBreakdown"
	| "attributeKeys"
	| "userPropertyKeys"
	| "groupPropertyKeys"
	| "pages"
	| "paths"

/** A read's answer: its rows, or `"failed"`. A slot left out is still loading. */
export type ParityAnswers = ReadonlyArray<readonly [Slot, unknown]>

/** What the Events tab's own controls hold. */
export type ParityLocal = Readonly<{ query?: string; kind?: EventKindFilter }>

export type ParityState = readonly [name: string, search: Search, answers: ParityAnswers, local: ParityLocal]

const RAIL: ParityAnswers = [["breakdowns", BREAKDOWNS]]
const EVENTS_READ: ParityAnswers = [...RAIL, ["events", EVENTS], ["previousEvents", PREVIOUS]]
const FUNNEL_SIDE: ParityAnswers = [
	...RAIL,
	["events", EVENTS],
	["pages", PAGES],
	["attributeKeys", ATTRIBUTE_KEYS],
	["userPropertyKeys", USER_PROPERTY_KEYS],
	["groupPropertyKeys", GROUP_PROPERTY_KEYS],
]
const FUNNEL_READ: ParityAnswers = [...FUNNEL_SIDE, ["funnel", FUNNEL], ["previousFunnel", PREVIOUS_FUNNEL]]
const PATHS_SIDE: ParityAnswers = [...RAIL, ["events", EVENTS], ["pages", PAGES]]

const CAPPED: ReadonlyArray<EventRow> = Arr.makeBy(201, (index) => ({
	eventName: `event_${index}`,
	kind: index % 3 === 0 ? "navigation" : "custom",
	count: 1_000 - index,
	sessions: 500 - index,
	persons: 300 - Math.floor(index / 2),
}))

const NOBODY: ReadonlyArray<FunnelRow> = [
	{ name: "signup_started", value: 0 },
	{ name: "signup_completed", value: 0 },
]

const NOBODY_CONVERTED: ReadonlyArray<FunnelRow> = [
	{ name: "signup_started", value: 1_206 },
	{ name: "signup_completed", value: 0, p50Ms: 0, p90Ms: 0, sinceStartP50Ms: 0, sinceStartP90Ms: 0 },
]

const FUNNELS = { tab: "funnels", steps: SIGNUP_TO_PAID, within: WITHIN_SECONDS } as const
const TWO_STEPS: ReadonlyArray<FunnelStep> = SIGNUP_TO_PAID.slice(0, 2)
const CUSTOM = { startTime: "2026-11-01 00:00:00", endTime: "2026-11-02 00:00:00" }
const ANCHOR = { kind: "event", eventName: "signup_completed" } as const

const FILTERED_STEPS: ReadonlyArray<FunnelStep> = Arr.map(SIGNUP_TO_PAID, (step) =>
	step.kind === "event" && step.eventName === "signup_completed"
		? { ...step, attributeEquals: { method: "google" } }
		: step,
)

const MIXED_STEPS: ReadonlyArray<FunnelStep> = [
	{ kind: "session", dimension: "referrerHost", value: "news.ycombinator.com" },
	{ kind: "page", pagePath: "/pricing", host: "maple.dev" },
	{ kind: "event", eventName: "signup_completed" },
]

export const PARITY_STATES: ReadonlyArray<ParityState> = [
	["events-loading", {}, [], {}],
	["events-loaded", {}, EVENTS_READ, {}],
	["events-filtered-rail", { country: "DE", deviceType: "desktop" }, EVENTS_READ, {}],
	// The table filtered to a few names: the stats still read every one.
	["events-capped", {}, [...RAIL, ["events", CAPPED], ["previousEvents", PREVIOUS]], { query: "event_19" }],
	["events-empty", {}, [...RAIL, ["events", []], ["previousEvents", []]], {}],
	[
		"events-failed",
		{},
		[
			["breakdowns", "failed"],
			["events", "failed"],
		],
		{},
	],
	["events-no-match", {}, EVENTS_READ, { query: "zzz" }],
	["events-kind-custom", {}, EVENTS_READ, { query: "sign", kind: "custom" }],
	["events-kind-screens", {}, EVENTS_READ, { kind: "screen" }],
	["events-custom-range", CUSTOM, EVENTS_READ, {}],
	["funnels-new", { tab: "funnels" }, FUNNEL_SIDE, {}],
	["funnels-new-no-events", { tab: "funnels" }, [...RAIL, ["events", []]], {}],
	["funnels-loading", FUNNELS, FUNNEL_SIDE, {}],
	["funnels-dropoff", FUNNELS, FUNNEL_READ, {}],
	["funnels-bars", { ...FUNNELS, view: "bars" }, FUNNEL_READ, {}],
	["funnels-no-previous", FUNNELS, [...FUNNEL_SIDE, ["funnel", FUNNEL]], {}],
	[
		"funnels-breakdown",
		{ ...FUNNELS, breakdown: "utmSource" },
		[...FUNNEL_READ, ["funnelBreakdown", FUNNEL_BY_SOURCE]],
		{},
	],
	[
		"funnels-by-plan",
		{ ...FUNNELS, breakdown: "user:plan" },
		[...FUNNEL_READ, ["funnelBreakdown", FUNNEL_BY_PLAN]],
		{},
	],
	["funnels-breakdown-loading", { ...FUNNELS, breakdown: "country" }, FUNNEL_READ, {}],
	[
		"funnels-breakdown-empty",
		{ ...FUNNELS, breakdown: "country" },
		[...FUNNEL_READ, ["funnelBreakdown", []]],
		{},
	],
	[
		"funnels-breakdown-failed",
		{ ...FUNNELS, breakdown: "attribute:plan" },
		[...FUNNEL_READ, ["funnelBreakdown", "failed"]],
		{},
	],
	[
		"funnels-one-step",
		{ tab: "funnels", steps: SIGNUP_TO_PAID.slice(0, 1), breakdown: "country" },
		[...FUNNEL_SIDE, ["funnel", FUNNEL.slice(0, 1)], ["previousFunnel", PREVIOUS_FUNNEL.slice(0, 1)]],
		{},
	],
	[
		"funnels-nobody-user",
		{ tab: "funnels", steps: TWO_STEPS, keyBy: "user" },
		[...FUNNEL_SIDE, ["funnel", NOBODY]],
		{},
	],
	["funnels-nobody-person", { tab: "funnels", steps: TWO_STEPS }, [...FUNNEL_SIDE, ["funnel", NOBODY]], {}],
	[
		"funnels-nobody-converted",
		{ tab: "funnels", steps: TWO_STEPS, keyBy: "session" },
		[...FUNNEL_SIDE, ["funnel", NOBODY_CONVERTED]],
		{},
	],
	["funnels-failed", FUNNELS, [...FUNNEL_SIDE, ["funnel", "failed"]], {}],
	["funnels-filter", { ...FUNNELS, steps: FILTERED_STEPS }, FUNNEL_READ, {}],
	["funnels-mixed-steps", { tab: "funnels", steps: MIXED_STEPS }, FUNNEL_SIDE, {}],
	["paths-new", { tab: "paths" }, PATHS_SIDE, {}],
	["paths-loading", { tab: "paths", anchor: ANCHOR }, PATHS_SIDE, {}],
	["paths-after", { tab: "paths", anchor: ANCHOR }, [...PATHS_SIDE, ["paths", PATHS]], {}],
	[
		"paths-before",
		{
			tab: "paths",
			anchor: { kind: "page", pagePath: "/pricing" },
			direction: "before",
			depth: 2,
			branches: 6,
		},
		[...PATHS_SIDE, ["paths", PATHS]],
		{},
	],
	["paths-failed", { tab: "paths", anchor: ANCHOR }, [...PATHS_SIDE, ["paths", "failed"]], {}],
	["paths-nobody", { tab: "paths", anchor: ANCHOR }, [...PATHS_SIDE, ["paths", []]], {}],
]
