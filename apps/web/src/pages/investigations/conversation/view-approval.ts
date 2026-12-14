// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { WIDGET_TYPES } from "@maple/domain/http"
import { EMPTY_VALUE, countLabel } from "@maple/ui/lib/format"
import { asArray, asRecord, asString, safeParseJson } from "./approval-parse"
import type { IconName } from "@maple/views/kit/Icon"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Record as Rec, Option } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// The dashboard tools' approval summaries. Icons and labels follow the widget-type registry:
// `chart` and unknown kinds read as a line.

const ICONS = new Map<string, IconName>([
	["line", "ChartLineIcon"],
	["bar", "ChartBarIcon"],
	["area", "ChartBarTrendUpIcon"],
	["pie", "CirclePercentageIcon"],
	["funnel", "ArrowTrendDownIcon"],
	["hbar", "ChartBarHorizontalIcon"],
	["heatmap", "LayersIcon"],
	["histogram", "ChartBarIcon"],
	["gauge", "SlidersIcon"],
	["markdown", "FileIcon"],
	["table", "GridIcon"],
	["list", "MenuIcon"],
	["paths", "BranchForkIcon"],
	["stat", "CirclePercentageIcon"],
])

const LABELS = new Map<string, string>(
	Arr.map(Rec.toEntries(WIDGET_TYPES), ([type, meta]) => [type, meta.label]),
)

const panelTypeOf = (visualization: string): string => (ICONS.has(visualization) ? visualization : "line")
const vizIcon = (visualization: string): IconName => ICONS.get(panelTypeOf(visualization)) ?? "ChartLineIcon"
const vizLabel = (visualization: string): string => LABELS.get(panelTypeOf(visualization)) ?? "Line"

type Widget = Readonly<{ visualization: string; title: string; source?: string; groupBy?: string }>

const normalizeWidget = (raw: unknown): ReadonlyArray<Widget> => {
	const obj = asRecord(raw)
	if (obj === undefined) return []
	const display = asRecord(obj.display)
	const dataSource = asRecord(obj.dataSource)
	const params = asRecord(dataSource?.params)
	const source = asString(dataSource?.endpoint) ?? asString(obj.source) ?? asString(params?.source)
	const groupBy = asString(params?.group_by) ?? asString(obj.group_by)
	return [
		{
			visualization: asString(obj.visualization) ?? "chart",
			title: asString(display?.title) ?? asString(obj.title) ?? "Untitled widget",
			...Option.match(Option.fromUndefinedOr(source), {
				onNone: () => undefined,
				onSome: (source) => ({ source }),
			}),
			...Option.match(Option.fromUndefinedOr(groupBy), {
				onNone: () => undefined,
				onSome: (groupBy) => ({ groupBy }),
			}),
		},
	]
}

/** A JSON-string argument parsed to an object or a list; anything else is absent. */
const parsedRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined => {
	const result = safeParseJson(value)
	return result.ok ? asRecord(result.value) : undefined
}

const parsedArray = (value: unknown): ReadonlyArray<unknown> | undefined => {
	const result = safeParseJson(value)
	return result.ok ? asArray(result.value) : undefined
}

const widgetRow = <M>(h: Html.H<M>, widget: Widget) =>
	HStack(h, {
		gap: "2",
		align: "center",
		className: "rounded-md border border-border-subtle bg-surface-well px-2 py-1.5",
	}).children(
		Icon(h, vizIcon(widget.visualization), {
			className: typographyClass({ tone: "muted", className: "size-3.5 shrink-0" }),
		}),
		Typography(h, { size: "xs", weight: "medium", truncate: true }).children(widget.title),
		widget.source === undefined
			? []
			: [Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(widget.source)],
		widget.groupBy === undefined
			? []
			: [
					Badge(h, { variant: "outline", size: "xs", className: "ml-auto px-1.5" }).children(
						widget.groupBy,
					),
				],
	)

const widgetList = <M>(
	h: Html.H<M>,
	widgets: ReadonlyArray<Widget>,
	max = 8,
): ReadonlyArray<View.Content<M>> => {
	if (widgets.length === 0) return []
	const overflow = Num.subtract(widgets.length, Num.ReducerMin.combine(max, widgets.length))
	return [
		h.div.class("space-y-1").children(
			Arr.map(widgets.slice(0, max), (widget) => widgetRow(h, widget)),
			overflow > 0
				? [
						h.div
							.class("px-2 text-2xs text-muted-foreground")
							.children("+ ", String(overflow), " more"),
					]
				: [],
		),
	]
}

const section = <M>(h: Html.H<M>, title: string, children: ReadonlyArray<View.Content<M>>) =>
	h.div.class("space-y-1.5").children(Eyebrow(h, { as: "div" }, [title]), children)

const fieldChip = <M>(h: Html.H<M>, label: string, value: string) =>
	Badge(h, { variant: "outline", weight: "normal", className: "gap-1" }).children(
		Typography(h, { tone: "muted" }).children(label),
		Typography(h, { mono: true }).children(value),
	)

const heading = <M>(
	h: Html.H<M>,
	glyph: IconName,
	title: ReadonlyArray<string>,
	dashboardId: string | null,
) =>
	HStack(h, { gap: "2" }).children(
		Icon(h, glyph, { className: typographyClass({ tone: "muted", className: "size-3.5 shrink-0" }) }),
		Typography(h, { size: "sm", weight: "medium" }).children(title),
		dashboardId === null
			? []
			: [
					Badge(h, { variant: "outline", size: "xs", mono: true, className: "ml-auto" }).children(
						dashboardId,
					),
				],
	)

/** The widgets of a `dashboard_json`, else of a `widgets` list. */
const widgetsOf = (input: Readonly<Record<string, unknown>>): ReadonlyArray<Widget> => {
	const dashboard = safeParseJson(input.dashboard_json)
	if (dashboard.ok) return Arr.flatMap(asArray(asRecord(dashboard.value)?.widgets) ?? [], normalizeWidget)
	const simple = safeParseJson(input.widgets)
	return simple.ok ? Arr.flatMap(asArray(simple.value) ?? [], normalizeWidget) : []
}

type Input = Readonly<Record<string, unknown>>

const createDashboard = <M>(h: Html.H<M>, obj: Input) => {
	const name = asString(obj.name) ?? "Untitled dashboard"
	const description = asString(obj.description)
	const serviceName = asString(obj.service_name)
	const isCustom = Boolean(obj.dashboard_json) || Boolean(obj.widgets)
	const widgets = widgetsOf(obj)
	const inner = parsedRecord(obj.dashboard_json)
	const innerName = asString(inner?.name) ?? asString(inner?.title)
	return h.div.class("space-y-3").children(
		HStack(h, { gap: "2" }).children(
			Icon(h, "PlusIcon", {
				className: typographyClass({ tone: "muted", className: "size-3.5 shrink-0" }),
			}),
			h.div.class("min-w-0 flex-1").children(
				Typography(h, { size: "sm", weight: "medium", truncate: true, as: "div" }).children(name),
				innerName !== undefined && innerName !== name
					? [
							Typography(h, {
								size: "2xs",
								tone: "muted",
								truncate: true,
								as: "div",
							}).children("Inner title: ", innerName),
						]
					: [],
			),
		),
		description === undefined
			? []
			: [Typography(h, { size: "xs", tone: "muted", as: "div" }).children(description)],
		HStack(h, { gap: "1.5", align: "stretch", wrap: true }).children(
			fieldChip(h, "template", asString(obj.template) ?? (isCustom ? "Custom" : "service-health")),
			serviceName === undefined ? [] : [fieldChip(h, "service", serviceName)],
			fieldChip(h, "time", asString(obj.time_range) ?? "1h"),
		),
		widgets.length > 0
			? [section(h, `Widgets (${widgets.length})`, widgetList(h, widgets))]
			: !isCustom
				? [
						h.div
							.class(
								"rounded-md border border-dashed border-border-subtle px-2 py-1.5 text-2xs text-muted-foreground",
							)
							.children("Template will generate widgets automatically."),
					]
				: [],
	)
}

const changeLine = <M>(h: Html.H<M>, label: string, value: string, valueClass?: string) =>
	Typography(h, { size: "xs", as: "div" }).children(
		Typography(h, { tone: "muted" }).children(label),
		h.span.class(valueClass).children(value),
	)

const updateDashboard = <M>(h: Html.H<M>, obj: Input) => {
	const name = asString(obj.name)
	const description = asString(obj.description)
	const timeRange = asString(obj.time_range)
	const isReplacement = Boolean(obj.dashboard_json)
	const widgets = isReplacement ? widgetsOf(obj) : []
	return h.div
		.class("space-y-3")
		.children(
			heading(h, "PencilIcon", ["Update dashboard"], asString(obj.dashboard_id) ?? EMPTY_VALUE),
			h.div
				.class("space-y-1")
				.children(
					name === undefined ? [] : [changeLine(h, "New name: ", name, "font-medium")],
					description === undefined ? [] : [changeLine(h, "New description: ", description)],
					timeRange === undefined
						? []
						: [changeLine(h, "New time range: ", timeRange, "font-mono")],
					name === undefined &&
						description === undefined &&
						timeRange === undefined &&
						!isReplacement
						? [
								Typography(h, { size: "xs", tone: "muted", as: "div" }).children(
									"No metadata changes",
								),
							]
						: [],
				),
			isReplacement
				? [
						section(
							h,
							widgets.length > 0
								? `Full replacement · ${countLabel(widgets.length, "widget")}`
								: "Full replacement",
							[
								h.div
									.class("mb-1.5")
									.children(
										Badge(h, { variant: "destructive", size: "xs" }).children(
											"Replaces entire dashboard",
										),
									),
								...widgetList(h, widgets),
							],
						),
					]
				: [],
		)
}

/** `layout_json` as `x,y · w×h`, else auto-placed. */
const layoutLabel = (layout: Input | undefined): string => {
	if (layout === undefined) return "auto-placed"
	const { x, y, w, h } = layout
	return typeof x === "number" && typeof y === "number" && typeof w === "number" && typeof h === "number"
		? `${x},${y} · ${w}×${h}`
		: "auto-placed"
}

const addWidget = <M>(h: Html.H<M>, obj: Input) => {
	const visualization = asString(obj.visualization) ?? "chart"
	const display = parsedRecord(obj.display_json)
	const dataSource = parsedRecord(obj.data_source_json)
	const endpoint = asString(dataSource?.endpoint)
	const serviceName = asString(asRecord(dataSource?.params)?.service_name)
	return h.div.class("space-y-3").children(
		heading(h, "PlusIcon", ["Add widget"], asString(obj.dashboard_id) ?? EMPTY_VALUE),
		Panel(h, { tone: "well", edge: "subtle", className: "p-2" }).children(
			HStack(h, { gap: "2" }).children(
				Icon(h, vizIcon(visualization), {
					className: "size-4 shrink-0 text-muted-foreground",
				}),
				h.div.class("min-w-0 flex-1").children(
					Typography(h, { size: "xs", weight: "medium", truncate: true, as: "div" }).children(
						asString(display?.title) ?? "Untitled widget",
					),
					endpoint === undefined
						? []
						: [
								Typography(h, {
									size: "2xs",
									tone: "muted",
									truncate: true,
									as: "div",
								}).children(endpoint),
							],
				),
			),
		),
		HStack(h, { gap: "1.5", align: "stretch", wrap: true }).children(
			fieldChip(h, "viz", vizLabel(visualization)),
			serviceName === undefined ? [] : [fieldChip(h, "service", serviceName)],
			fieldChip(h, "layout", layoutLabel(parsedRecord(obj.layout_json))),
		),
	)
}

const updateWidget = <M>(h: Html.H<M>, obj: Input) => {
	const visualization = asString(obj.visualization)
	const display = parsedRecord(obj.display_json)
	const dataSource = parsedRecord(obj.data_source_json)
	const layout = parsedRecord(obj.layout_json)
	const title = asString(display?.title)
	const endpoint = asString(dataSource?.endpoint)
	const changes: ReadonlyArray<Readonly<{ label: string; detail: string | undefined }>> = [
		...(visualization === undefined ? [] : [{ label: "Visualization", detail: visualization }]),
		...(display === undefined
			? []
			: [
					{
						label: "Display config",
						detail: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(title), (title) => `title: ${title}`),
						),
					},
				]),
		...(dataSource === undefined
			? []
			: [
					{
						label: "Data source",
						detail: Option.getOrUndefined(
							Option.map(
								Option.fromUndefinedOr(endpoint),
								(endpoint) => `endpoint: ${endpoint}`,
							),
						),
					},
				]),
		...(layout === undefined ? [] : [{ label: "Layout", detail: undefined }]),
	]
	return h.div
		.class("space-y-3")
		.children(
			heading(h, "PencilIcon", ["Update widget"], null),
			HStack(h, { gap: "1.5", align: "stretch", wrap: true }).children(
				fieldChip(h, "dashboard", asString(obj.dashboard_id) ?? EMPTY_VALUE),
				fieldChip(h, "widget", asString(obj.widget_id) ?? EMPTY_VALUE),
			),
			section(h, `Changes (${changes.length})`, [
				changes.length === 0
					? Typography(h, { size: "xs", tone: "muted", as: "div" }).children("No changes")
					: h.ul
							.class("space-y-1 text-xs")
							.children(
								Arr.map(changes, ({ label, detail }) =>
									HStack(h, { gap: "2", align: "stretch", as: "li" }).children(
										Typography(h, { weight: "medium" }).children(label),
										detail === undefined
											? []
											: [
													Typography(h, { tone: "muted", truncate: true }).children(
														detail,
													),
												],
									),
								),
							),
			]),
		)
}

const removeWidget = <M>(h: Html.H<M>, obj: Input) =>
	HStack(h, { gap: "2", align: "start" }).children(
		Icon(h, "TrashIcon", { className: "mt-0.5 size-3.5 shrink-0 text-destructive" }),
		Typography(h, { size: "xs", as: "div", className: "leading-relaxed" }).children(
			"Remove widget ",
			InlineCode(h).children(asString(obj.widget_id) ?? EMPTY_VALUE),
			" from dashboard",
			" ",
			InlineCode(h).children(asString(obj.dashboard_id) ?? EMPTY_VALUE),
			".",
		),
	)

const reorderWidgets = <M>(h: Html.H<M>, obj: Input) => {
	const ids = Arr.flatMap(parsedArray(obj.layouts_json) ?? [], (entry) => {
		const id = asString(asRecord(entry)?.id)
		return id === undefined ? [] : [id]
	})
	const preview = ids.slice(0, 4)
	const overflow = Num.subtract(ids.length, preview.length)
	return h.div.class("space-y-2").children(
		heading(
			h,
			"GridIcon",
			["Reorder ", ids.length > 0 ? countLabel(ids.length, "widget") : "widgets"],
			asString(obj.dashboard_id) ?? EMPTY_VALUE,
		),
		preview.length === 0
			? []
			: [
					HStack(h, { gap: "1", align: "stretch", wrap: true }).children(
						Arr.map(preview, (id) =>
							InlineCode(h, {
								size: "3xs",
								tone: "muted",
								className: "px-1.5 py-0.5",
							}).children(id),
						),
						overflow > 0
							? [
									Typography(h, { size: "3xs", tone: "muted" }).children(
										"+ ",
										String(overflow),
										" more",
									),
								]
							: [],
					),
				],
	)
}

const SUMMARIES = new Map<string, <M>(h: Html.H<M>, obj: Input) => View.Content<M>>([
	["create_dashboard", createDashboard],
	["update_dashboard", updateDashboard],
	["add_dashboard_widget", addWidget],
	["update_dashboard_widget", updateWidget],
	["remove_dashboard_widget", removeWidget],
	["reorder_dashboard_widgets", reorderWidgets],
])

/** The registered approval summaries; `null` for a tool that falls back to the key-value list. */
export const DashboardSummary = <M>(h: Html.H<M>, toolName: string, input: unknown) => {
	const summary = SUMMARIES.get(toolName)
	return summary === undefined ? null : summary(h, asRecord(input) ?? {})
}
