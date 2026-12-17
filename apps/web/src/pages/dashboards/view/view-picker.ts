// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Add widget": the picker dialog, its section tabs and the preset cards with their previews. */
import {
	LIST_PRESET_SAMPLE_ROWS,
	STAT_PRESET_SAMPLE_VALUES,
	TABLE_PRESET_SAMPLE_ROWS,
} from "@maple/web-data/dashboards/widget-preset-samples"
import type { WidgetPresetDefinition } from "@maple/web-data/dashboards/widget-presets"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { type ChartRuntime, isChartRuntimeReady } from "@maple/views/charts/chart-runtime"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { CardButton } from "@maple/views/kit/CardButton"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogDescription, DialogHeader, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { chartFrameClass } from "@maple/views/kit/chart-frame.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, String as Str } from "effect"
import { sampleDataOf } from "../model/kit/chart-registry"
import { CHART_STYLES, PICKER_SECTIONS, PICKER_TABS, type PickerSection } from "./lib/picker-catalog"
import { formatCell, formatStatValue } from "../kit/tiles"
import { registryChartView } from "../kit/tiles-chart"
import { ViewMessage } from "./messages"

type H = Html.H<ViewMessage>

export const PICKER_ID = "dashboard-widget-picker"

export type PickerOptions = Readonly<{
	open: boolean
	tab: string
	charts: Readonly<Record<string, Chart.Model>>
	themeColors: ThemeColors | null
	chartRuntime: ChartRuntime
	nowMs: number | null
}>

const PickerCard = (
	h: H,
	title: string,
	description: string,
	onClick: ViewMessage,
	preview: View.Content<ViewMessage>,
) =>
	CardButton(h, { className: vstackClass({ gap: "3", className: "p-3" }) })
		.on("click", onClick)
		.children(
			h.div
				.class("w-full overflow-hidden rounded-sm border border-border-subtle bg-surface-well p-2")
				.children(preview),
			VStack(h, { gap: "0.5" }).children(
				Typography(h, { size: "xs", weight: "medium", as: "div" }).children(title),
				description !== "" &&
					Typography(h, { size: "2xs", tone: "muted", as: "div" }).children(description),
			),
		)

/** A heading on the All tab, then a responsive three-column grid of cards. */
const PickerSectionView = (
	h: H,
	title: string,
	showHeading: boolean,
	cards: ReadonlyArray<View.Content<ViewMessage>>,
) =>
	VStack(h, { gap: "3" }).children(
		showHeading && Eyebrow(h, { as: "h3" }, [title]),
		h.div.class("grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3").children(...cards),
	)

/** The preset's title over its thumbnail, in a 4:3 box. */
const PreviewFrame = (
	h: H,
	title: string | undefined,
	className: string,
	children: ReadonlyArray<View.Content<ViewMessage>>,
) =>
	h.div
		.class(`aspect-[4/3] ${className}`)
		.children(
			Typography(h, { size: "3xs", tone: "muted", as: "div" }).children(
				...(title === undefined ? [] : [title]),
			),
			...children,
		)

/** The chart over its registry sample rows. */
const ChartPreview = (h: H, options: PickerOptions, chartId: string, key: string) => {
	const slot = `picker:${key}`
	const content =
		options.themeColors === null || !isChartRuntimeReady(options.chartRuntime) || options.nowMs === null
			? ChartSkeleton(h, "area")
			: registryChartView(h, {
					slot: `picker-${key}`,
					chart: options.charts[slot] ?? Chart.init(),
					onChart: (message) => ViewMessage.GotPickerChartMessage({ slot, message }),
					theme: options.themeColors,
					chartRuntime: options.chartRuntime,
					nowMs: options.nowMs,
					timeZone: "UTC",
					chartId,
					data: sampleDataOf(chartId),
					className: chartFrameClass("fill"),
				})
	return h.div.class("aspect-[4/3] w-full overflow-hidden").children(content)
}

/** A miniature table of the preset's columns over sample rows. */
const RowsPreview = (
	h: H,
	preset: WidgetPresetDefinition,
	rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
) => {
	const columns = preset.display.columns ?? []
	const align = (value: string | undefined) => styleText({ textAlign: value ?? "left" })
	return PreviewFrame(h, preset.display.title, "flex flex-col overflow-hidden", [
		Table(h, { size: "xs", variant: "bare", scroll: false }).children(
			TableHeader(h).children(
				TableRow(h, "border-b border-border").children(
					...Arr.map(columns, (column) =>
						TableHead(h, [column.header], "px-1 py-0.5", "4xs").attr(
							"style",
							align(column.align),
						),
					),
				),
			),
			TableBody(h).children(
				...Arr.map(rows, (row) =>
					TableRow(h).children(
						...Arr.map(columns, (column) =>
							TableCell(h, "max-w-[80px] truncate px-1 py-0.5 text-4xs")
								.attr("style", align(column.align))
								.children(formatCell(row[column.field], column.unit)),
						),
					),
				),
			),
		),
	])
}

/** The note's first lines, markdown syntax stripped. */
const MarkdownPreview = (h: H, preset: WidgetPresetDefinition) => {
	const lines = Arr.filter(
		Str.split("\n")(preset.display.markdown?.content ?? ""),
		(line) => Str.trim(line).length > 0,
	).slice(0, 4)
	return PreviewFrame(
		h,
		preset.display.title,
		"flex flex-col gap-1 overflow-hidden p-1",
		Arr.map(lines, (line) =>
			Typography(h, {
				as: "div",
				truncate: true,
				size: "4xs",
				weight: Str.startsWith("#")(line) ? "semibold" : undefined,
				tone: Str.startsWith("#")(line) ? undefined : "muted",
			}).children(Str.replace(/[*`]/g, "")(Str.replace(/^#+\s*/, "")(line))),
		),
	)
}

const PresetPreview = (
	h: H,
	options: PickerOptions,
	entry: PickerSection,
	preset: WidgetPresetDefinition,
) => {
	switch (entry.preview) {
		case "stat":
			return PreviewFrame(
				h,
				preset.display.title,
				"flex flex-col items-center justify-center gap-1.5",
				[
					Typography(h, { size: "lg", weight: "semibold", numeric: true, as: "div" }).children(
						formatStatValue(
							STAT_PRESET_SAMPLE_VALUES[preset.id] ?? 0,
							preset.display.unit,
							preset.display.prefix,
							preset.display.suffix,
						),
					),
				],
			)
		case "rows":
			return RowsPreview(
				h,
				preset,
				(entry.id === "table" ? TABLE_PRESET_SAMPLE_ROWS : LIST_PRESET_SAMPLE_ROWS)[preset.id] ?? [],
			)
		case "markdown":
			return MarkdownPreview(h, preset)
		case "chart":
			return PreviewFrame(h, preset.display.title, vstackClass({ gap: "1.5" }), [
				ChartPreview(h, options, preset.display.chartId ?? entry.defaultChartId, preset.id),
			])
	}
}

const Sections = (h: H, options: PickerOptions) => {
	const isVisible = (id: string) => options.tab === "all" || options.tab === id
	const showHeading = options.tab === "all"
	return [
		isVisible("charts") &&
			PickerSectionView(
				h,
				"Charts",
				showHeading,
				Arr.map(CHART_STYLES, (style) =>
					PickerCard(
						h,
						style.label,
						style.description,
						ViewMessage.ClickedChartStyle({ chartId: style.chartId }),
						ChartPreview(h, options, style.chartId, style.chartId),
					),
				),
			),
		...Arr.map(
			Arr.filter(PICKER_SECTIONS, (entry) => isVisible(entry.id)),
			(entry) =>
				PickerSectionView(
					h,
					entry.label,
					showHeading,
					Arr.map(entry.presets, (preset) =>
						PickerCard(
							h,
							preset.name,
							preset.description,
							ViewMessage.ClickedWidgetPreset({ presetId: preset.id }),
							PresetPreview(h, options, entry, preset),
						),
					),
				),
		),
	]
}

/** "Add widget", its section tabs, and the cards. */
export const WidgetPicker = (h: H, options: PickerOptions) =>
	Dialog(h, {
		key: PICKER_ID,
		props: { id: PICKER_ID, kind: "dialog", open: options.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? ViewMessage.ClosedPicker() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "sm:max-w-4xl" })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", PICKER_ID).children("Add widget"),
					DialogDescription(h, "dialog", PICKER_ID).children(
						"Choose a visualization type to add to your dashboard.",
					),
				),
				TabsView(h, {
					key: "widget-picker-tabs",
					idBase: 300,
					values: Arr.map(PICKER_TABS, (tab) => tab.id),
					selected: options.tab,
					variant: "underline",
					labels: Arr.map(PICKER_TABS, (tab) => tab.label),
					className: "min-w-0 gap-0 border-b border-border",
					listClassName: "max-w-full justify-start overflow-x-auto gap-x-0 px-3 py-0",
					tabClassName:
						"h-auto shrink-0 whitespace-nowrap grow-0 px-3 py-2.5 text-xs sm:h-auto sm:text-xs",
					panel: () => undefined,
					onSelect: (value) => ViewMessage.PickedPickerTab({ value }),
				}),
				VStack(h, { gap: "5", className: "max-h-[60vh] overflow-y-auto py-5 px-4" }).children(
					...Sections(h, options),
				),
			) ?? h.text(""),
	})
