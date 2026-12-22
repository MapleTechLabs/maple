/** The sessions list's filter rail (Effect UI): the counted lists, the evaluation scores and the ranges. */
import type { Html } from "effect/ui/html"
import type { AiEvaluatorSummary, AiSessionDistribution } from "@maple/domain/http"
import { getServiceColor } from "@maple/ui/lib/colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	modelVendorColor,
	modelVendorIcon,
	vendorColor,
	vendorIcon,
	vendorLabel,
} from "@maple/views/lib/ai-vendor"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { FilterSection, type FilterSectionConfig } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarDivider,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { RangeFilterSection } from "@maple/views/kit/filters/RangeFilterSection"
import { InfoHint } from "@maple/views/kit/InfoHint"
import { Label } from "@maple/views/kit/Label"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { percentilePresets, toLogBuckets } from "@maple/views/kit/filters/range-distribution"
import type { RangePreset } from "@maple/views/kit/filters/range-distribution"
import type { RangeUnit } from "@maple/views/kit/filters/range-format"
import type { RangeBucket } from "@maple/views/kit/filters/range-distribution"
import { Number as Num, Array as Arr, Order, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { DetectedModel } from "../model/kit/detected-models"
import {
	evaluationOf,
	evaluationOptionKey,
	hasFilters,
	parseEvaluationOptionKey,
	RANGE_PARAMS,
	type Search,
} from "./derive"
import type { ListFacet } from "./schemas"
import type { Distributions, Facets, RangeKey } from "./schemas"
import { RANGE_UNITS } from "./schemas"
import { ListMessage as Msg } from "./messages"

type H = Html.H<Msg>

const QUICK_PRESET: RangePreset = { key: "quick", label: "Quick", value: "<10s", max: 10 }
const SINGLE_CALL_PRESET: RangePreset = { key: "single", label: "Single call", value: "1", min: 1, max: 1 }
const NO_TOOLS_PRESET: RangePreset = { key: "none", label: "No tools", value: "0", max: 0 }

/** One range section's histogram and presets. */
const distributionControls = (
	distribution: AiSessionDistribution | undefined,
	unit: RangeUnit,
	stepsPerOctave: number,
	intents: ReadonlyArray<RangePreset>,
	scale = 1,
): { histogram?: ReadonlyArray<RangeBucket>; presets: ReadonlyArray<RangePreset> } =>
	distribution === undefined
		? { presets: intents }
		: {
				histogram: toLogBuckets(
					Arr.map(distribution.buckets, (bucket) => ({
						floor: Num.multiply(bucket.floor, scale),
						count: bucket.count,
					})),
					stepsPerOctave,
				),
				presets: [
					...intents,
					...percentilePresets(
						Num.multiply(distribution.p50, scale),
						Num.multiply(distribution.p95, scale),
						unit,
					),
				],
			}

type RangeSpec = Readonly<{
	range: RangeKey
	title: string
	description?: string
	unitLabel?: string
	controls: (distributions: Distributions | undefined) => ReturnType<typeof distributionControls>
}>

const RANGES: ReadonlyArray<RangeSpec> = [
	{
		range: "duration",
		title: "Session length",
		controls: (d) =>
			distributionControls(d?.durationMs, "s", 2, [QUICK_PRESET], Num.divideUnsafe(1, 1000)),
	},
	{
		range: "cost",
		title: "Cost",
		description: "As priced by the instrumentation.",
		unitLabel: "priced sessions",
		controls: (d) => distributionControls(d?.cost, "usd", 2, []),
	},
	{
		range: "tokens",
		title: "Tokens",
		controls: (d) => distributionControls(d?.totalTokens, "count", 1, []),
	},
	{
		range: "llmCalls",
		title: "LLM calls",
		controls: (d) => distributionControls(d?.llmCalls, "count", 1, [SINGLE_CALL_PRESET]),
	},
	{
		range: "toolCalls",
		title: "Tool calls",
		unitLabel: "sessions with tools",
		controls: (d) => distributionControls(d?.toolCalls, "count", 1, [NO_TOOLS_PRESET]),
	},
]

/** What the rail reads from the page's Model and reads. */
export type RailState = Readonly<{
	search: Search
	hasEvals: boolean
	sections: FilterSectionsModel
	rangeDrafts: Readonly<Record<string, Readonly<{ min: string; max: string }>>>
	histogramHover: Readonly<Record<string, number>>
	histogramDrag: Readonly<Record<string, number>>
	detect: (model: string) => DetectedModel
	distributions: Distributions | undefined
	evaluators: ReadonlyArray<AiEvaluatorSummary>
}>

const toSections = (message: FilterSectionsMessage) => Msg.GotFilterSections({ message })

const numberOrUndefined = (value: unknown): number | undefined =>
	typeof value === "number" ? value : undefined

const RangeSection = (h: H, state: RailState, spec: RangeSpec) => {
	const [minKey, maxKey] = RANGE_PARAMS[spec.range]
	const { histogram, presets } = spec.controls(state.distributions)
	const ids = `agent-sessions-range-${spec.range}`
	return RangeFilterSection(h, {
		title: spec.title,
		description: spec.description,
		unit: RANGE_UNITS[spec.range],
		histogram,
		histogramUnitLabel: spec.unitLabel,
		histogramHover: state.histogramHover[spec.range],
		histogramDrag: state.histogramDrag[spec.range],
		onHistogram: (event) => Msg.GotHistogramEvent({ range: spec.range, event }),
		minValue: numberOrUndefined(state.search[minKey]),
		maxValue: numberOrUndefined(state.search[maxKey]),
		draft: state.rangeDrafts[spec.range] ?? { min: "", max: "" },
		presets,
		ids: { panel: `${ids}-panel`, min: `${ids}-min`, max: `${ids}-max` },
		sections: state.sections,
		toSectionsMessage: toSections,
		onDraftChange: (min, max) => Msg.ChangedRangeDraft({ range: spec.range, min, max }),
		onCommitDraft: Msg.CommittedRangeDraft({ range: spec.range }),
		onApply: (min, max) => Msg.AppliedRange({ range: spec.range, min, max }),
	})
}

type FacetSpec = Readonly<{ title: string; facet: ListFacet; isSearchable: boolean; description?: string }>

const FacetSection = (
	h: H,
	state: RailState,
	spec: FacetSpec,
	options: Facets[ListFacet],
	extra: Partial<FilterSectionConfig<Msg>> = {},
) =>
	FilterSection(h, {
		title: spec.title,
		options,
		selected: state.search[spec.facet] ?? [],
		isSearchable: spec.isSearchable,
		description: spec.description,
		sections: state.sections,
		toSectionsMessage: toSections,
		onToggle: (name) => Msg.ToggledFacetOption({ facet: spec.facet, name }),
		...extra,
	})

/** One checkbox with its info mark; the title sits on the text only, so the mark's tooltip is the one it shows. */
const SingleCheckbox = (h: H, title: string, description: string, isChecked: boolean, onToggle: Msg) => {
	// ARIA references read a space as the gap between two ids.
	const inputId = `filter-${Str.replaceAll(" ", "-")(title)}`
	return HStack(h, { gap: "2", align: "center", className: "py-1.5" }).children(
		...Checkbox(h, { id: `${inputId}-checkbox`, inputId, isChecked, onToggle }),
		Label(h, {
			className:
				"flex-1 min-w-0 flex items-center gap-1.5 cursor-pointer text-xs text-foreground font-normal sm:text-xs",
		})
			.attrs({ for: inputId, id: labelId(inputId) })
			.children(
				Typography(h, { truncate: true }).attr("title", title).children(title),
				InfoHint(h, description),
			),
	)
}

/** Maple's own session checks: listed after the org's evaluators, which they would crowd out. */
const isSessionCheck = (evaluator: { readonly sources: ReadonlyArray<string> }) =>
	Arr.contains(evaluator.sources, "maple_check")

/** The evaluation score options: each evaluator once per verdict it gave, counted in scores. */
const evaluationOptions = (evaluators: ReadonlyArray<AiEvaluatorSummary>) => {
	const sorted: ReadonlyArray<AiEvaluatorSummary> = Arr.sort(
		evaluators,
		Order.mapInput(Order.Boolean, isSessionCheck),
	)
	return Arr.flatMap(sorted, (evaluator) => [
		...(evaluator.filterableFailCount > 0
			? [
					{
						name: evaluationOptionKey({ name: evaluator.name, verdict: "fail" }),
						count: evaluator.filterableFailCount,
					},
				]
			: []),
		...(evaluator.filterablePassCount > 0
			? [
					{
						name: evaluationOptionKey({ name: evaluator.name, verdict: "pass" }),
						count: evaluator.filterablePassCount,
					},
				]
			: []),
	])
}

/** An option's label: the evaluator's name and the verdict, e.g. "Context window: fail". */
const evaluationOptionLabel = (key: string): string => {
	const option = parseEvaluationOptionKey(key)
	return option === undefined ? key : `${option.name}: ${option.verdict}`
}

/** The evaluation score section, for `llmEvals` orgs with scores in the window or a filter set. */
const EvaluationSection = (h: H, state: RailState) => {
	if (!state.hasEvals) return null
	const current = evaluationOf(state.search)
	const options = evaluationOptions(state.evaluators)
	if (options.length === 0 && current === undefined) return null
	return FilterSection(h, {
		title: "Evaluation score",
		options,
		selected: current === undefined ? [] : [evaluationOptionKey(current)],
		isSearchable: options.length > 8,
		description:
			"Sessions whose latest score from this evaluator has this verdict, on any of their traces or on the session itself. Counts are scores, not sessions.",
		sections: state.sections,
		toSectionsMessage: toSections,
		onToggle: (key) => Msg.ToggledEvaluation({ key }),
		getOptionLabel: evaluationOptionLabel,
	})
}

const LoadedRail = (h: H, state: RailState, facets: Facets, isWaiting: boolean) => {
	const { search, detect } = state
	const isFiltered = hasFilters(search)
	if (facets.vendors.length === 0 && facets.services.length === 0 && !isFiltered)
		return FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting }).children(
		FilterSidebarHeader(h, isFiltered ? { onClear: Msg.ClickedClearAllFilters() } : {}),
		FilterSidebarBody(h, "agent-sessions-filters", [
			SingleCheckbox(
				h,
				"Hide single-trace sessions",
				"A framework that reports no session ID gets one session per trace. This hides those; a session with its own ID stays, however many traces it spans.",
				search.grouped === true,
				Msg.ToggledGrouped(),
			),
			FacetSection(
				h,
				state,
				{ title: "Environment", facet: "environments", isSearchable: false },
				facets.environments,
			),
			FacetSection(
				h,
				state,
				{ title: "Service", facet: "services", isSearchable: true },
				facets.services,
				{
					colorOf: getServiceColor,
				},
			),
			FacetSection(
				h,
				state,
				{
					title: "Agent",
					facet: "agents",
					isSearchable: true,
					description: "Sessions where any agent span carries this agent name.",
				},
				facets.agents,
			),
			FacetSection(
				h,
				state,
				{
					title: "Tool",
					facet: "tools",
					isSearchable: true,
					description: "Sessions that called this tool at least once.",
				},
				facets.tools,
			),
			EvaluationSection(h, state),
			FacetSection(
				h,
				state,
				{
					title: "Framework",
					facet: "vendors",
					isSearchable: false,
					description:
						"The agent framework that ran the session, recognized at ingest from the attributes its instrumentation writes. Unidentified is AI telemetry no known framework matched.",
				},
				facets.vendors,
				{ getOptionLabel: vendorLabel, getOptionIcon: vendorIcon, getOptionIconColor: vendorColor },
			),
			FacetSection(
				h,
				state,
				{
					title: "Model",
					facet: "models",
					isSearchable: true,
					description: "Sessions where any agent span ran on this model.",
				},
				facets.models,
				{
					getOptionLabel: (name) => detect(name).displayName,
					getOptionIcon: (name) => modelVendorIcon(detect(name)),
					getOptionIconColor: (name) => modelVendorColor(detect(name)),
				},
			),
			FacetSection(
				h,
				state,
				{
					title: "Provider",
					facet: "providers",
					isSearchable: true,
					description:
						"Sessions where any agent span names this provider (gen_ai.provider.name, or the older gen_ai.system).",
				},
				facets.providers,
			),
			FacetSection(
				h,
				state,
				{
					title: "Operation",
					facet: "operations",
					isSearchable: false,
					description:
						"Sessions where any agent span is this kind of call (gen_ai.operation.name).",
				},
				facets.operations,
			),
			FilterSidebarDivider(h),
			...Arr.map(RANGES, (spec) => RangeSection(h, state, spec)),
		]),
	)
}

/** The rail: loading, its failure (quiet when the list shows the same one), or its sections. */
export const FiltersRail = (
	h: H,
	state: RailState,
	facets: AsyncResult.AsyncResult<Facets, LoadFailure>,
	listFailure: LoadFailure | undefined,
) =>
	AsyncResult.matchWithError(facets, {
		onInitial: () => FilterSidebarLoading(h, 4),
		onDefect: (defect) => FilterSidebarError(h, toLoadFailure(defect), undefined, listFailure),
		onError: (failure) => FilterSidebarError(h, failure, undefined, listFailure),
		onSuccess: ({ value, waiting }) => LoadedRail(h, state, value, waiting),
	})
