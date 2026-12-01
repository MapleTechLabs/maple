// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { productAnalyticsPageSpec } from "../../native/pages/product-analytics"
import type { Search } from "../../native/pages/product-analytics/definition"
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
} from "../../native/pages/product-analytics/fixture-data"
import {
	isThisWindow,
	type ProductAnalyticsAnswers,
	productAnalyticsIslandLayers,
} from "../../native/pages/product-analytics/fixtures"
import { ProductAnalyticsPageNoDeps } from "../../native/pages/product-analytics/ProductAnalyticsPage"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/product-analytics?item=<state>&data=worst`: the Events, Funnels and Paths tabs (Effect UI)
// inside the real shell, one state at a time, over fixture events.

const ITEMS = [
	"events",
	"events-empty",
	"events-loading",
	"funnels",
	"funnels-bars",
	"funnels-breakdown",
	"funnels-by-plan",
	"funnels-filter",
	"funnels-new",
	"funnels-error",
	"paths",
	"paths-new",
] as const
type Item = (typeof ITEMS)[number]

const FUNNELS = { tab: "funnels", steps: SIGNUP_TO_PAID, within: WITHIN_SECONDS } as const

const SEARCH = {
	events: {},
	"events-empty": {},
	"events-loading": {},
	funnels: FUNNELS,
	"funnels-bars": { ...FUNNELS, view: "bars" },
	"funnels-breakdown": { ...FUNNELS, breakdown: "utmSource" },
	"funnels-by-plan": { ...FUNNELS, breakdown: "user:plan" },
	"funnels-filter": {
		...FUNNELS,
		steps: Arr.map(SIGNUP_TO_PAID, (step) =>
			step.kind === "event" && step.eventName === "signup_completed"
				? { ...step, attributeEquals: { method: "google" } }
				: step.kind === "event" && step.eventName === "plan_started"
					? { ...step, attributeEquals: { plan: "pro" } }
					: step,
		),
	},
	"funnels-new": { tab: "funnels" },
	"funnels-error": FUNNELS,
	paths: { tab: "paths", anchor: { kind: "event", eventName: "signup_completed" } },
	"paths-new": { tab: "paths" },
} satisfies { readonly [K in Item]: Search }

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/product-events/funnel"
				: "The warehouse timed out.",
		),
	)

/** The fixture week as the warehouse would answer each read, or the state's stand-in. */
const answersOf = (item: Item, data: LabData): ProductAnalyticsAnswers => ({
	breakdowns: () => Effect.succeed(BREAKDOWNS),
	events: (args) =>
		item === "events-loading"
			? Effect.never
			: Effect.succeed(item === "events-empty" ? [] : isThisWindow(args) ? EVENTS : PREVIOUS),
	funnel: (args) =>
		item === "funnels-error"
			? Effect.fail(failure(data))
			: Effect.succeed(isThisWindow(args) ? FUNNEL : PREVIOUS_FUNNEL),
	funnelBreakdown: () => Effect.succeed(item === "funnels-by-plan" ? FUNNEL_BY_PLAN : FUNNEL_BY_SOURCE),
	attributeKeys: ({ scope }) =>
		Effect.succeed(
			scope === "user" ? USER_PROPERTY_KEYS : scope === "group" ? GROUP_PROPERTY_KEYS : ATTRIBUTE_KEYS,
		),
	pages: () => Effect.succeed(PAGES),
	paths: () => Effect.succeed(PATHS),
})

export const lab = nativeShellLab("Product analytics", {
	path: "/lab/product-analytics",
	items: ITEMS,
	route: AppRoute.ProductAnalytics({ search: {} }),
	orgId: "org_lab_product_analytics",
	page: (item, data) =>
		defineNativePage(
			"ProductAnalytics",
			ProductAnalyticsPageNoDeps.pipe(
				Component.provide(productAnalyticsIslandLayers(answersOf(item, data))),
			),
			{
				...productAnalyticsPageSpec,
				props: (_route, envelope) => ({ search: SEARCH[item], ...envelope }),
			},
		),
})
