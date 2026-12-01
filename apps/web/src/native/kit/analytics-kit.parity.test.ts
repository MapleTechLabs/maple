// @effect-diagnostics experimentalApiUsage:off
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { parityDifference } from "@maple/views/parity/render"
import { AsyncData } from "foldkit"
import { describe, expect, it } from "vitest"
import type { AnalyticsFilters } from "../../page/analytics/filters"
import { analyticsFilterRail, type Breakdowns } from "../../page/kit/analytics-filter-rail"
import { type StepDraft, stepBuilder, stepFilterLine, type StepSuggestion } from "../../page/kit/funnel-steps"
import { BREAKDOWNS } from "../pages/product-analytics/fixture-data"
import { AnalyticsFilterRail } from "./AnalyticsFilterRail"
import { StepBuilder, StepFilterLine } from "./FunnelSteps"

const EMPTY: Breakdowns = {
	referrerHosts: [],
	countries: [],
	deviceTypes: [],
	browsers: [],
	operatingSystems: [],
	languages: [],
	utmSources: [],
	utmMediums: [],
	utmCampaigns: [],
	entryPaths: [],
	exitPaths: [],
	hosts: [],
}

const WITH_UTM: Breakdowns = {
	...BREAKDOWNS,
	referrerHosts: [{ name: "(none)", count: 40 }, ...BREAKDOWNS.referrerHosts],
	utmSources: [
		{ name: "twitter", count: 30 },
		{ name: "news.ycombinator.com", count: 12 },
	],
	utmMediums: [{ name: "cpc", count: 9 }],
}

const failure = toLoadFailure(new Error("The warehouse is down"))

type RailCase = Readonly<{
	name: string
	breakdowns: AsyncData.AsyncData<Breakdowns, typeof failure>
	filters: AnalyticsFilters
	failed?: ReadonlyArray<string>
	events?: ReadonlyArray<{ name: string; count: number }>
	hasTraffic?: boolean
	showsFailureElsewhere?: boolean
}>

const RAILS: ReadonlyArray<RailCase> = [
	{ name: "loading", breakdowns: AsyncData.Loading(), filters: {} },
	{ name: "failed", breakdowns: AsyncData.Failure({ error: failure }), filters: {} },
	{
		name: "failed elsewhere",
		breakdowns: AsyncData.Failure({ error: failure }),
		filters: {},
		showsFailureElsewhere: true,
	},
	{ name: "nothing to filter", breakdowns: AsyncData.Success({ data: EMPTY }), filters: {} },
	{
		name: "empty but filtered",
		breakdowns: AsyncData.Success({ data: EMPTY }),
		filters: { country: "DE" },
	},
	{ name: "loaded", breakdowns: AsyncData.Success({ data: BREAKDOWNS }), filters: {} },
	{
		name: "filtered, a favicon failed, events and traffic",
		breakdowns: AsyncData.Success({ data: WITH_UTM }),
		filters: { country: "DE", visitorType: "new", referrerHost: "github.com", traffic: "humans" },
		failed: ["google.com"],
		events: [{ name: "signup_started", count: 12 }],
		hasTraffic: true,
	},
	{
		name: "refreshing",
		breakdowns: AsyncData.Refreshing({ data: BREAKDOWNS }),
		filters: { deviceType: "desktop" },
	},
]

describe("analytics filter rail parity", () => {
	it.each(RAILS)("$name", async (rail) => {
		const common = {
			id: "rail",
			breakdowns: rail.breakdowns,
			filters: rail.filters,
			showsFailureElsewhere: rail.showsFailureElsewhere ?? false,
			sections: initFilterSections(),
			failedFavicons: rail.failed ?? [],
			onSections: () => "sections",
			onToggle: () => "toggle",
			onChange: () => "change",
			onClear: "clear",
			onFaviconFailed: () => "favicon",
		}
		const options =
			rail.hasTraffic === true ? { ...common, traffic: { onToggle: () => "traffic" } } : common
		expect(
			await parityDifference(
				(h) => analyticsFilterRail(h, options),
				(h) => AnalyticsFilterRail(h, options),
			),
		).toBeNull()
	})
})

const EVENT_NAMES: ReadonlyArray<StepSuggestion> = [
	{ name: "signup_started", count: 1_206 },
	{ name: "signup_completed", count: 742 },
	{ name: "unknown_count", count: null },
]
const PAGE_PATHS: ReadonlyArray<StepSuggestion> = [{ name: "/pricing", count: 2_300 }]

const BUILDERS: ReadonlyArray<
	Readonly<{ name: string; steps: ReadonlyArray<StepDraft>; maxSteps: number; scope: "funnel" | "paths" }>
> = [
	{ name: "no steps", steps: [], maxSteps: 8, scope: "funnel" },
	{
		name: "every step kind",
		steps: [
			{ kind: "session", dimension: "utmSource", value: "twitter" },
			{ kind: "page", pagePath: "/pricing", host: "maple.dev" },
			{ kind: "page", pagePath: "" },
			{ kind: "event", eventName: "signup_completed" },
			{ kind: "event", eventName: "typed_not_listed" },
			{ kind: "event", eventName: "" },
		],
		maxSteps: 8,
		scope: "funnel",
	},
	{
		name: "full",
		steps: [
			{ kind: "event", eventName: "signup_started" },
			{ kind: "event", eventName: "signup_completed" },
		],
		maxSteps: 2,
		scope: "funnel",
	},
	{ name: "a paths anchor", steps: [{ kind: "page", pagePath: "/pricing" }], maxSteps: 1, scope: "paths" },
	{ name: "an empty anchor", steps: [{ kind: "event", eventName: "" }], maxSteps: 1, scope: "paths" },
]

describe("funnel step builder parity", () => {
	it.each(BUILDERS)("$name", async (builder) => {
		const shared = {
			scope: builder.scope,
			steps: builder.steps,
			eventNames: EVENT_NAMES,
			pagePaths: builder.scope === "paths" ? [] : PAGE_PATHS,
			maxSteps: builder.maxSteps,
		}
		expect(
			await parityDifference(
				(h) =>
					stepBuilder(h, {
						...shared,
						slotPrefix: "parity",
						combos: {},
						selects: {},
						onCombo: () => "combo",
						onSelect: () => "select",
						onEdit: () => "edit",
					}),
				(h) => StepBuilder(h, { ...shared, resetKey: "0", onEdit: () => "edit" }),
			),
		).toBeNull()
	})

	it("an event step's filter line, parsing and not", async () => {
		const steps: ReadonlyArray<StepDraft> = [
			{ kind: "event", eventName: "signup_completed", filterClause: 'plan = "pro"' },
			{ kind: "event", eventName: "plan_started", filterClause: "plan =" },
		]
		const errorOf = (index: number) => (index === 1 ? "Expected a value after =" : undefined)
		const valueOf = (step: StepDraft) => (step.kind === "event" ? (step.filterClause ?? "") : "")
		expect(
			await parityDifference(
				(h) =>
					stepBuilder(h, {
						scope: "funnel",
						slotPrefix: "parity",
						steps,
						eventNames: EVENT_NAMES,
						pagePaths: PAGE_PATHS,
						maxSteps: 8,
						combos: {},
						selects: {},
						onCombo: () => "combo",
						onSelect: () => "select",
						onEdit: () => "edit",
						eventStepExtra: (step, index) =>
							stepFilterLine(h, {
								id: `filter-${index}`,
								index,
								value: valueOf(step),
								error: errorOf(index),
								onInput: () => "input",
								submit: { onEnter: "enter" },
							}),
					}),
				(h) =>
					StepBuilder(h, {
						scope: "funnel",
						steps,
						eventNames: EVENT_NAMES,
						pagePaths: PAGE_PATHS,
						maxSteps: 8,
						resetKey: "0",
						onEdit: () => "edit",
						eventStepExtra: (step, index) =>
							StepFilterLine(h, {
								id: `filter-${index}`,
								index,
								value: valueOf(step),
								error: errorOf(index),
								onInput: () => "input",
								onEnter: "enter",
							}),
					}),
			),
		).toBeNull()
	})
})
