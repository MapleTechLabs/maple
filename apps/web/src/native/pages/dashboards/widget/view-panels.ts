// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The funnel and paths panels: their steps (or anchor), population filter and add-ons, then Run preview. */
import type { View } from "@effect/ui"
import {
	FUNNEL_MAX_STEPS,
	PATHS_MAX_BRANCHES,
	PATHS_MAX_DEPTH,
	QUERY_BUILDER_DATA_SOURCES,
} from "@maple/query-model"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Input } from "@maple/views/kit/Input"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Record as Rec } from "effect"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import { parseFunnelStepFilter } from "../../../../page/dashboards/widget/funnel-filters"
import { validationErrorOf } from "../../../../page/dashboards/widget/lowering"
import { ProductEdit } from "../../../../page/dashboards/widget/product-edit"
import type { Suggestion } from "../../../../page/dashboards/widget/suggestions"
import { StepBuilder, StepEdit, StepFilterLine, type StepScope } from "../../../kit/FunnelSteps"
import type { StepDraft } from "../../../../page/kit/funnel-steps"
import { lookupField } from "../../../../page/kit/autocomplete-lookups"
import type { EditorH, EditorR, EditorView } from "./editor"
import type { WidgetEditorMessage as Msg } from "./messages"
import {
	addOnBar,
	breakdownRow,
	keyByRow,
	panelShell,
	populationFilter,
	product,
	rowLabel,
	runRow,
	windowRow,
} from "./view-product"

type Content = View.Content<Msg, EditorR>

/** A lookup's rows; the event names fall back to the provider's when it answered first (no counts). */
const suggestionsOf = (v: EditorView, lookup: "eventNames" | "pagePaths"): ReadonlyArray<Suggestion> => {
	const own = v.suggestions[lookup]
	if (own !== undefined) return own
	if (lookup !== "eventNames") return []
	return Arr.map(lookupField(v.slots?.productEventNames, "keys"), (name) => ({
		name,
		count: null,
		field: null,
	}))
}

const stepFilterId = (scope: StepScope, index: number): string => `widget-step-${scope}-${index}-filter`

/** The step builder, with an attribute filter under each event step of a funnel. */
const steps = (
	h: EditorH,
	v: EditorView,
	options: Readonly<{
		scope: StepScope
		steps: ReadonlyArray<StepDraft>
		hasFilters: boolean
		maxSteps: number
	}>,
) =>
	StepBuilder(h, {
		scope: options.scope,
		steps: options.steps,
		eventNames: suggestionsOf(v, "eventNames"),
		pagePaths: suggestionsOf(v, "pagePaths"),
		maxSteps: options.maxSteps,
		resetKey: "widget-editor",
		onEdit: (edit) => product(ProductEdit.Step({ scope: options.scope, edit })),
		eventStepExtra: options.hasFilters
			? (step, index) => {
					const filterClause = step.filterClause ?? ""
					const parsed = parseFunnelStepFilter(filterClause)
					const changed = (value: string) =>
						product(
							ProductEdit.Step({
								scope: options.scope,
								edit: StepEdit.ChangedText({ index, field: "filterClause", value }),
							}),
						)
					return StepFilterLine(h, {
						id: stepFilterId(options.scope, index),
						index,
						value: filterClause,
						error: parsed.ok ? undefined : parsed.error,
						onInput: changed,
						onEnter: changed(filterClause),
						completes: true,
					})
				}
			: undefined,
	})

const FUNNEL_ADD_ONS = [
	{ key: "keyBy", label: "Count by" },
	{ key: "window", label: "Window" },
	{ key: "breakdown", label: "Breakdown" },
] as const

export const funnelPanel = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => {
	const funnel = state.funnel
	const hasAddOn = Arr.some(Rec.values(funnel.addOns), Boolean)
	return [
		panelShell(h, v, "funnel-source", QUERY_BUILDER_DATA_SOURCES, [
			h.div.class("space-y-1.5").children(
				HStack(h, { gap: "2", align: "baseline" }).children(
					Eyebrow(h, {}, ["Steps"]),
					Typography(h, { size: "3xs", tone: "muted", mono: true }).children(
						"in order · session step only first · up to 10",
					),
				),
				steps(h, v, {
					scope: "funnel",
					steps: funnel.steps,
					hasFilters: true,
					maxSteps: FUNNEL_MAX_STEPS,
				}),
			),
			populationFilter(h, v, "funnel", funnel.filterClause, "Funnel population filter"),
			addOnBar(h, FUNNEL_ADD_ONS, funnel.addOns, (key) =>
				product(ProductEdit.ToggledFunnelAddOn({ key })),
			),
			...(hasAddOn
				? [
						h.div.class("space-y-2 pt-1").children(
							funnel.addOns.keyBy && keyByRow(h, "funnel", funnel.keyBy),
							funnel.addOns.window &&
								windowRow(h, "funnel", funnel.windowSeconds, {
									label: "Window",
									ariaLabel: "Conversion window",
									className: "h-8 w-40 text-xs",
									hint: "the whole chain must complete within this long of step 1",
								}),
							funnel.addOns.breakdown && breakdownRow(h, v, funnel.breakdownBy),
						),
					]
				: []),
		]),
		runRow(h, validationErrorOf(state)),
	]
}

const PATHS_ADD_ONS = [
	{ key: "keyBy", label: "Count by" },
	{ key: "window", label: "Within" },
	{ key: "include", label: "Include" },
	{ key: "exclude", label: "Exclude" },
] as const

const DEPTH_OPTIONS = Array.from({ length: PATHS_MAX_DEPTH }, (_, index) => ({
	value: String(index + 1),
	label: String(index + 1),
}))
const BRANCH_OPTIONS = Arr.map([3, 4, 6, PATHS_MAX_BRANCHES], (value) => ({
	value: String(value),
	label: String(value),
}))

const segments = <T extends string>(
	h: EditorH,
	ariaLabel: string,
	value: T,
	options: ReadonlyArray<{ value: T; label: string }>,
	onChange: (value: T) => Msg,
) => SegmentedSelect(h, { options, value, onChange, size: "sm", ariaLabel, className: "*:text-xs" })

const pathsAddOns = (h: EditorH, paths: EditorState["paths"]): ReadonlyArray<Content> => [
	...(paths.addOns.keyBy ? [keyByRow(h, "paths", paths.keyBy)] : []),
	...(paths.addOns.window
		? [
				windowRow(h, "paths", paths.windowSeconds, {
					label: "Within",
					ariaLabel: "Window",
					size: "sm",
					className: "w-40",
					hint: "of the anchor",
				}),
			]
		: []),
	...(paths.addOns.include
		? [
				HStack(h, { gap: "2" }).children(
					rowLabel(h, "Include"),
					segments(
						h,
						"Include",
						paths.include,
						[
							{ value: "all", label: "Events + pages" },
							{ value: "events", label: "Events" },
							{ value: "pages", label: "Pages" },
						],
						(include) => product(ProductEdit.SetPathsInclude({ include })),
					),
				),
			]
		: []),
	...(paths.addOns.exclude
		? [
				HStack(h, { gap: "2" }).children(
					rowLabel(h, "Exclude"),
					Input(h, {
						id: "widget-paths-exclude",
						size: "sm",
						className: "w-[320px] font-mono text-xs",
					})
						.attrs({ placeholder: "heartbeat, /, /health", "aria-label": "Excluded names" })
						.value(paths.excludeText)
						.on("input", ({ value }) => product(ProductEdit.ChangedPathsExclude({ value }))),
					Typography(h, { size: "2xs", tone: "muted" }).children(
						"event names or page paths, comma-separated, dropped before sequencing",
					),
				),
			]
		: []),
]

export const pathsPanel = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => {
	const paths = state.paths
	const hasAddOn = Arr.some(Rec.values(paths.addOns), Boolean)
	return [
		panelShell(
			h,
			v,
			"paths-source",
			["product_events"],
			[
				h.div.class("space-y-1.5").children(
					HStack(h, { gap: "2" }).children(
						Eyebrow(h, {}, ["Paths"]),
						segments(
							h,
							"Direction",
							paths.direction,
							[
								{ value: "after", label: "After" },
								{ value: "before", label: "Before" },
							],
							(direction) => product(ProductEdit.SetPathsDirection({ direction })),
						),
						Typography(h, { size: "3xs", tone: "muted", mono: true }).children(
							paths.direction === "after"
								? "what people did next, from the first time they hit the anchor"
								: "how people got there, back from the last time they hit the anchor",
						),
					),
					steps(h, v, { scope: "paths", steps: [paths.anchor], hasFilters: false, maxSteps: 1 }),
				),
				HStack(h, { wrap: true, className: "gap-x-4 gap-y-2" }).children(
					HStack(h, { gap: "2" }).children(
						rowLabel(h, "Steps"),
						segments(h, "Steps", String(paths.depth), DEPTH_OPTIONS, (depth) =>
							product(ProductEdit.SetPathsDepth({ depth: Number(depth) })),
						),
					),
					HStack(h, { gap: "2" }).children(
						rowLabel(
							h,
							"Branches",
							typographyClass({ size: "2xs", tone: "muted", className: "shrink-0" }),
						),
						segments(h, "Branches per step", String(paths.branches), BRANCH_OPTIONS, (branches) =>
							product(ProductEdit.SetPathsBranches({ branches: Number(branches) })),
						),
						Typography(h, { size: "2xs", tone: "muted" }).children(
							"named per step, the rest fold into Other",
						),
					),
				),
				populationFilter(h, v, "paths", paths.filterClause, "Paths population filter"),
				addOnBar(h, PATHS_ADD_ONS, paths.addOns, (key) =>
					product(ProductEdit.ToggledPathsAddOn({ key })),
				),
				...(hasAddOn ? [h.div.class("space-y-2 pt-1").children(...pathsAddOns(h, paths))] : []),
			],
		),
		runRow(h, validationErrorOf(state)),
	]
}
