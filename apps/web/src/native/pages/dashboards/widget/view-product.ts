// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The funnel and paths panels' shared rows: query A's shell, add-ons, population filter, count by, window, breakdown. */
import type { View } from "@effect/ui"
import { FUNNEL_SESSION_DIMENSION_LABEL, type FunnelPopulationFilterField } from "@maple/query-model"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { Button } from "@maple/views/kit/Button"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import type { SelectOption } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/ui/rule"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option, String as Str } from "effect"
import {
	FUNNEL_KEY_BY_OPTIONS,
	FUNNEL_SESSION_DIMENSIONS,
	FUNNEL_WINDOW_OPTIONS,
} from "../../../../page/dashboards/kit/funnel-definition"
import { toPanelType } from "../../../../page/dashboards/kit/chart-registry"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import { parseProductEventsFilterClause } from "../../../../page/dashboards/widget/funnel-filters"
import { isProductEventsFunnel } from "../../../../page/dashboards/widget/lowering"
import { ProductEdit } from "../../../../page/dashboards/widget/product-edit"
import {
	BREAKDOWN_ATTRIBUTE,
	BREAKDOWN_NONE,
	BREAKDOWN_SELECT_ID,
	keyBySelectId,
	windowSelectId,
} from "../../../../page/dashboards/widget/product-selects"
import type { StepScope } from "../../../../page/kit/funnel-steps"
import { QueryPanelBar } from "../../../kit/QueryPanelBar"
import { QueryBadge } from "../../../kit/query-panel/QueryPanel"
import { WhereField } from "../../../kit/WhereField"
import type { EditorH, EditorR, EditorView } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"
import { funnelPanel, pathsPanel } from "./view-panels"
import { listPanel } from "./view-list"
import { editorSelect } from "./view-select"

type Content = View.Content<Msg, EditorR>

export const product = (edit: ProductEdit): Msg => Msg.ChangedProduct({ edit })

const SOURCE_LABEL = {
	traces: "Traces",
	logs: "Logs",
	metrics: "Metrics",
	product_events: "Product events",
} as const

/** The shell of query A on Product events; `sourceId` is its source select. */
export const panelShell = (
	h: EditorH,
	v: EditorView,
	sourceId: string,
	sources: ReadonlyArray<keyof typeof SOURCE_LABEL>,
	children: ReadonlyArray<Content>,
) => {
	const isCollapsed = v.model.isProductPanelCollapsed
	return h.div.class("border rounded-md").children(
		editorSelect(
			h,
			sourceId,
			"product_events",
			Arr.map(sources, (value) => ({ value, label: SOURCE_LABEL[value] })),
			{
				size: "sm",
				className: "w-36 border-none bg-transparent shadow-none px-1",
				ariaLabel: "Query source",
				toView: (parts) =>
					QueryPanelBar(h).children(
						IconButton(
							h,
							{
								size: "icon-xs",
								label: isCollapsed ? "Expand query" : "Collapse query",
								hasTooltip: false,
								className: typographyClass({ tone: "muted", hoverTone: "foreground" }),
							},
							[Icon(h, isCollapsed ? "ChevronRightIcon" : "ChevronDownIcon")],
						).on("click", Msg.ToggledProductPanel()),
						QueryBadge(h, 0, "A"),
						...parts,
						h.div.class("flex-1"),
						Button(h, { variant: "ghost", size: "xs", isDisabled: true }, ["Remove"]),
					),
			},
		),
		!isCollapsed && h.div.class("p-3 space-y-3").children(...children),
	)
}

export const addOnBar = <K extends string>(
	h: EditorH,
	items: ReadonlyArray<{ key: K; label: string }>,
	active: Readonly<Record<K, boolean>>,
	onToggle: (key: K) => Msg,
) =>
	HStack(h, { gap: "1.5", align: "center", wrap: true, className: stripClass("dashed") }).children(
		...Arr.map(items, ({ key, label }) =>
			FilterChip(h, { size: "xs", isPressed: active[key], onClick: onToggle(key) }, [label]),
		),
	)

export const rowLabel = (
	h: EditorH,
	text: string,
	className = "w-16 shrink-0 text-2xs text-muted-foreground",
) => h.span.class(className).children(text)

/** Each facet's names under its population field. */
const facetsOf = (v: EditorView): Partial<Record<FunnelPopulationFilterField, Array<string>>> =>
	Arr.reduce(
		v.suggestions.facets ?? [],
		{},
		(facets: Partial<Record<FunnelPopulationFilterField, Array<string>>>, row) => {
			const field = row.field
			return field === null ? facets : { ...facets, [field]: [...(facets[field] ?? []), row.name] }
		},
	)

/** The population filter and its parse error (or what it means). */
export const populationFilter = (
	h: EditorH,
	v: EditorView,
	scope: StepScope,
	value: string,
	ariaLabel: string,
) => {
	const parsed = parseProductEventsFilterClause(value)
	return h.div.class("space-y-1").children(
		HStack(h, { gap: "2", align: "start" }).children(
			rowLabel(h, "Where", "w-16 shrink-0 pt-2 text-2xs text-muted-foreground"),
			WhereField(h, {
				key: `widget-${scope}-population`,
				props: {
					id: `widget-${scope}-population`,
					value,
					ariaLabel,
					placeholder: 'country = "DE" AND utm.source = "twitter"',
					rows: 1,
					className: "flex-1",
					textareaClassName: "min-h-[32px] resize-y text-xs",
					dataSource: "traces",
					scope: "product_events",
					values: { productEventFacets: facetsOf(v) },
					lookups: { attr: null, resource: null },
				},
				onEmit: (event) =>
					event._tag === "RequestedExpression"
						? product(ProductEdit.ChangedPopulationFilter({ scope, value: event.expression }))
						: undefined,
			}),
		),
		h.p
			.class("pl-18 text-2xs text-muted-foreground")
			.children(
				parsed.ok
					? "Only persons with a session matching these dimensions take part."
					: h.span.class(TONE_TEXT.crit).children(parsed.error),
			),
	)
}

const row = (h: EditorH, children: ReadonlyArray<Content>) => HStack(h, { gap: "2" }).children(...children)

/** Count by: the four keys, each with what it counts. */
export const keyByRow = (h: EditorH, scope: StepScope, value: string) =>
	editorSelect(
		h,
		keyBySelectId(scope),
		value,
		Arr.map(FUNNEL_KEY_BY_OPTIONS, (option) => ({ value: option.value, label: option.label })),
		{
			size: "sm",
			className: "w-56",
			ariaLabel: "Count by",
			renderItem: (option) => {
				const description = Arr.findFirst(
					FUNNEL_KEY_BY_OPTIONS,
					(candidate) => candidate.value === option.value,
				).pipe(
					Option.map((found) => found.description),
					Option.getOrElse(() => ""),
				)
				return [
					VStack(h, { as: "span" }).children(
						h.span.children(option.label),
						Typography(h, { size: "3xs", tone: "muted" }).children(description),
					),
				]
			},
			toView: (parts) => row(h, [rowLabel(h, "Count by"), ...parts]),
		},
	)

/** The window select; a stored window off the list is offered as its seconds. */
export const windowRow = (
	h: EditorH,
	scope: StepScope,
	seconds: number,
	inputs: Readonly<{ label: string; ariaLabel: string; size?: "sm"; className: string; hint: string }>,
) => {
	const options: ReadonlyArray<SelectOption> = [
		...Arr.map(FUNNEL_WINDOW_OPTIONS, (option) => ({ value: String(option.value), label: option.label })),
		...(Arr.every(FUNNEL_WINDOW_OPTIONS, (option) => option.value !== seconds)
			? [{ value: String(seconds), label: `${seconds}s` }]
			: []),
	]
	return editorSelect(h, windowSelectId(scope), String(seconds), options, {
		size: inputs.size,
		className: inputs.className,
		ariaLabel: inputs.ariaLabel,
		toView: (parts) =>
			row(h, [
				rowLabel(h, inputs.label),
				...parts,
				Typography(h, { size: "2xs", tone: "muted" }).children(inputs.hint),
			]),
	})
}

/** None, a session dimension, or `attribute:<key>` typed by hand. */
export const breakdownRow = (h: EditorH, v: EditorView, breakdownBy: string | undefined) => {
	const fromValue = breakdownBy !== undefined && Str.startsWith("attribute:")(breakdownBy)
	const isAttribute = fromValue || (v.model.breakdownAttribute.isActive && breakdownBy === undefined)
	const selected = isAttribute ? BREAKDOWN_ATTRIBUTE : (breakdownBy ?? BREAKDOWN_NONE)
	const key = fromValue ? Str.slice("attribute:".length)(breakdownBy) : v.model.breakdownAttribute.key
	return editorSelect(
		h,
		BREAKDOWN_SELECT_ID,
		selected,
		[
			{ value: BREAKDOWN_NONE, label: "None" },
			...Arr.map(FUNNEL_SESSION_DIMENSIONS, (dimension) => ({
				value: dimension,
				label: FUNNEL_SESSION_DIMENSION_LABEL[dimension],
			})),
			{ value: BREAKDOWN_ATTRIBUTE, label: "Attribute…" },
		],
		{
			size: "sm",
			className: "w-32 min-w-0",
			ariaLabel: "Break down by",
			toView: (parts) =>
				row(h, [
					rowLabel(h, "Breakdown"),
					HStack(h, { gap: "1.5" }).children(
						...parts,
						isAttribute &&
							Input(h, {
								id: "widget-funnel-breakdown-key",
								size: "sm",
								className: "w-40 font-mono text-xs",
							})
								.attrs({
									placeholder: "attribute key, e.g. plan",
									"aria-label": "Breakdown attribute key",
								})
								.value(key)
								.on("input", ({ value }) => Msg.ChangedBreakdownAttribute({ value })),
					),
					Typography(h, { size: "2xs", tone: "muted" }).children("one bar per group, top 6"),
				]),
		},
	)
}

/** Run preview under a panel, and the query letter it runs. */
export const runRow = (h: EditorH, error: string | null) =>
	HStack(h, { gap: "3" }).children(
		Button(h, { size: "sm", isDisabled: error !== null }, ["Run preview"]).on(
			"click",
			Msg.ClickedRunPreview(),
		),
		Typography(h, { size: "2xs", tone: "muted", className: "ml-auto" }).children("A"),
	)

/** The list, funnel or paths panel in place of the query panels. */
export const productPanel = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => {
	const panel = toPanelType(state.visualization, state.chartId)
	return panel === "list"
		? listPanel(h, v, state)
		: panel === "paths"
			? pathsPanel(h, v, state)
			: isProductEventsFunnel(state)
				? funnelPanel(h, v, state)
				: []
}
