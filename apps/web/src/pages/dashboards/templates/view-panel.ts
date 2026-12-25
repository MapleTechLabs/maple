import type { DashboardDocument } from "@maple/domain/http"
import type { V2DashboardTemplate } from "@maple/domain/http/v2"
import { pluralize } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { CANONICAL_COLS, colsForWidth } from "../kit/grid-breakpoints"
import { AsyncResult } from "effect/reactivity"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type * as Policy from "@maple/domain/policy"
import type { WidgetGate } from "../model/kit/widget-data"
import { styleText } from "@maple/views/kit/style-text"
import { MeasurePreview } from "./messages"
import { missingRequiredOf } from "./data"
import { PreviewTile, type PreviewTileProps } from "./PreviewTile"
import {
	CATEGORY_LABELS,
	compositionLabel,
	READINESS_WINDOW_LABEL,
	setupHref,
	type TemplateReadiness,
	templateIcon,
	widgetCountLabel,
} from "./data"
import { MAX_PREVIEW_WIDGETS, type Queries } from "./def"
import { TemplatesMessage } from "./messages"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Field, FieldDescription, type FieldIds, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

const Message = TemplatesMessage
type Message = TemplatesMessage
type H = Html.H<Message>

type PreviewWidget = DashboardDocument["widgets"][number]

/** What the panel draws from besides the template: the form, the grants and the preview's answer. */
export type PanelInputs = Readonly<{
	parameters: Readonly<Record<string, string>>
	isCreating: boolean
	grants: ReadonlyArray<Policy.Permission>
	nowMs: number | null
	previewWidth: number
	/** The preview was asked for: armed, and no required parameter is empty. */
	isPreviewRequested: boolean
	preview: Queries["preview"]
	previewWidgets: ReadonlyArray<PreviewWidget>
	/** Each shown widget's planned request over the preview's window. */
	gates: Readonly<Record<string, WidgetGate>>
	themeColors: ThemeColors | null
	chartRuntime: ChartRuntime
}>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const paramIds = (key: string): FieldIds => ({
	control: `template-param-${key}`,
	label: `template-param-${key}-label`,
	error: `template-param-${key}-error`,
})

/** Nothing selected yet. */
export const panelRestState = (h: H) =>
	Empty(h, "h-full").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "GridSquareCirclePlusIcon", { size: 18 })),
			EmptyTitle(h).children("Pick a template"),
			EmptyDescription(h).children(
				"You'll see every widget it builds, whether your data can fill them, and anything you need to name first.",
			),
		),
	)

const ROW_HEIGHT = 32
const CARD_CHROME = 58
const MIN_HEIGHT = new Map([
	["stat", Num.sum(CARD_CHROME, 80)],
	["gauge", Num.sum(CARD_CHROME, 108)],
	["markdown", Num.sum(CARD_CHROME, 28)],
])
const MIN_HEIGHT_DEFAULT = Num.sum(Num.sum(CARD_CHROME, 128), 94)

const heightFor = (widget: PreviewWidget): number =>
	Num.ReducerMax.combine(
		Num.multiply(widget.layout.h, ROW_HEIGHT),
		MIN_HEIGHT.get(widget.visualization) ?? MIN_HEIGHT_DEFAULT,
	)

/** A row of stats over a pair of charts at their real heights. */
const previewSkeleton = (h: H) => {
	const statHeight = `${MIN_HEIGHT.get("stat") ?? 0}px`
	return h.div
		.class("grid gap-2")
		.attr("style", styleText({ gridTemplateColumns: `repeat(${CANONICAL_COLS}, 1fr)` }))
		.children(
			Arr.map([0, 1, 2], () =>
				Skeleton(h, { className: "col-span-4 rounded-md", style: { height: statHeight } }),
			),
			Arr.map([0, 1], () =>
				Skeleton(h, {
					className: "col-span-6 rounded-md",
					style: { height: `${MIN_HEIGHT_DEFAULT}px` },
				}),
			),
		)
}

/** The template's widgets drawn over the org's own data. */
const livePreview = (h: H, panel: PanelInputs, template: V2DashboardTemplate, timeZone: string) => {
	// A required parameter still empty holds the preview back: say what it waits on.
	if (!panel.isPreviewRequested) {
		const missing = missingRequiredOf(template, panel.parameters)
		return missing.length === 0
			? previewSkeleton(h)
			: Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					`Fill in ${Arr.join(missing, ", ")} to preview this template.`,
				)
	}
	const preview = panel.preview
	return AsyncResult.isSuccess(preview)
		? previewBody(h, panel, timeZone, preview.value.variables)
		: AsyncResult.isFailure(preview)
			? HStack(h, {
					gap: "2",
					align: "center",
					className:
						"text-muted-foreground rounded-md border border-border border-dashed p-4 text-xs",
				}).children(
					Icon(h, "CircleWarningIcon", { size: 14 }),
					"Couldn't build the preview. You can still create the dashboard.",
				)
			: previewSkeleton(h)
}

const previewBody = (
	h: H,
	panel: PanelInputs,
	timeZone: string,
	variables: PreviewTileProps["variables"],
) => {
	const widgets = panel.previewWidgets
	if (widgets.length === 0)
		return Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"This template starts you with an empty dashboard.",
		)
	const shown = widgets.slice(0, MAX_PREVIEW_WIDGETS)
	const hidden = Num.subtract(widgets.length, shown.length)
	const cols = panel.previewWidth > 0 ? colsForWidth(panel.previewWidth) : CANONICAL_COLS
	return VStack(h, { gap: "2" }).children(
		h.div
			.class("grid gap-2")
			.attr("style", styleText({ gridTemplateColumns: `repeat(${cols}, 1fr)` }))
			.onMount(MeasurePreview())
			.children(
				Arr.map(shown, (widget) =>
					h.div
						.key(widget.id)
						.class("min-w-0")
						.attr(
							"style",
							styleText({
								gridColumn: `span ${Num.ReducerMin.combine(widget.layout.w, cols)}`,
								height: `${heightFor(widget)}px`,
							}),
						)
						.children(
							PreviewTile(h, {
								key: widget.id,
								props: {
									widget,
									gate: panel.gates[widget.id] ?? null,
									nowMs: panel.nowMs,
									timeZone,
									themeColors: panel.themeColors,
									chartRuntime: panel.chartRuntime,
									variables,
								},
							}),
						),
				),
			),
		hidden > 0 &&
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				`${hidden} more ${pluralize(hidden, "widget")} below the fold.`,
			),
	)
}

/** What the org needs before the widgets fill in. */
const requirementBlock = (
	h: H,
	template: V2DashboardTemplate,
	readiness: TemplateReadiness | undefined,
	nowMs: number,
	timeZone: string,
): ReadonlyArray<View.Content<Message>> => {
	const requirement = template.requirement
	if (requirement === null) return []
	// Until the check answers, neither claim is true.
	const isReady = readiness?.ready === true
	const isMissing = readiness?.ready === false
	const lastSeen = readiness?.lastSeen ?? null
	return [
		VStack(h, { gap: "2.5" }).children(
			Eyebrow(h, { variant: "label" }, ["What it needs"]),
			HStack(h, { gap: "2.5", align: "start" }).children(
				isReady
					? HStack(h, {
							align: "center",
							justify: "center",
							as: "span",
							className: "bg-severity-info size-4 shrink-0 rounded-xs",
						}).children(Icon(h, "CheckIcon", { size: 10, className: "text-background" }))
					: h.span.class("border-input size-4 shrink-0 rounded-full border-[1.5px]"),
				VStack(h, { gap: "1", shrink: true, className: "grow" }).children(
					HStack(h, { gap: "2.5", align: "baseline", wrap: true }).children(
						readiness?.prefixLabel === null || readiness?.prefixLabel === undefined
							? []
							: [
									h.span
										.class(
											cn(
												typographyClass({ size: "sm", mono: true }),
												isReady ? "text-foreground" : "text-muted-foreground",
											),
										)
										.children(readiness.prefixLabel),
								],
						Typography(h, { size: "sm", tone: isReady ? "foreground" : "muted" }).children(
							isReady
								? requirement.kind === "telemetry"
									? "trace data is arriving"
									: "metrics are arriving"
								: isMissing
									? `no matching ${requirement.kind === "telemetry" ? "trace data" : "metrics"} in ${READINESS_WINDOW_LABEL}`
									: requirement.kind === "telemetry"
										? "trace data"
										: "metrics",
						),
						requirement.kind !== "telemetry" && readiness !== undefined
							? [
									h.span
										.class("ml-auto shrink-0 text-2xs text-muted-foreground tabular-nums")
										.children(
											String(readiness.metricCount),
											" ",
											pluralize(readiness.metricCount, "metric"),
											lastSeen === null || !Number.isFinite(toEpochMs(lastSeen))
												? []
												: [
														" · ",
														RelativeTime(h, {
															value: lastSeen,
															nowMs,
															timeZone,
															prefix: "last seen",
														}),
													],
										),
								]
							: [],
					),
					Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
						isReady ? "Collected by" : "Emitted by",
						" ",
						requirement.collector,
						".",
						isMissing &&
							requirement.hint !== undefined &&
							requirement.hint !== null &&
							requirement.hint !== ""
							? [` ${requirement.hint}`]
							: [],
					),
				),
			),
		),
	]
}

/** The parameter form: one labelled input per template parameter. */
const parameterFields = (
	h: H,
	panel: PanelInputs,
	template: V2DashboardTemplate,
): ReadonlyArray<View.Content<Message>> =>
	template.parameters.length === 0
		? []
		: [
				VStack(h, { gap: "2.5" }).children(
					Eyebrow(h, { variant: "label" }, ["Parameters"]),
					VStack(h, { gap: "4", className: "max-w-95" }).children(
						Arr.map(template.parameters, (parameter) =>
							Field(h, { className: "items-stretch gap-2", state: IDLE })
								.key(parameter.key)
								.children(
									HStack(h, { gap: "2", align: "baseline" }).children(
										FieldLabel(h, { ids: paramIds(parameter.key), state: IDLE }).children(
											parameter.label,
										),
										Typography(h, { size: "2xs", tone: "muted" }).children(
											parameter.required ? "required" : "optional",
										),
									),
									Input(h, { id: `template-param-${parameter.key}` })
										.attr(
											"placeholder",
											!(
												parameter.placeholder === undefined ||
												parameter.placeholder === null
											)
												? parameter.placeholder
												: undefined,
										)
										.value(panel.parameters[parameter.key] ?? "")
										.on("input", ({ value }) =>
											Message.ChangedParameter({ key: parameter.key, value }),
										),
									parameter.description === undefined ||
										parameter.description === null ||
										parameter.description === ""
										? []
										: [
												FieldDescription(h, {
													ids: paramIds(parameter.key),
													className: "text-2xs",
													state: IDLE,
												}).children(parameter.description),
											],
								),
						),
					),
				),
			]

/** The sticky create row: Create, or Set up + Create it anyway for a gated template. */
const createRow = (h: H, panel: PanelInputs, template: V2DashboardTemplate, isReady: boolean) => {
	const missing = missingRequiredOf(template, panel.parameters)
	const create = Message.ClickedCreate({ templateId: template.id })
	return ActionBar(h, {
		label: "Create dashboard",
		className: "mt-6",
		leading: [
			Typography(h, { size: "2xs", tone: "muted", as: "p", className: "min-w-0" }).children(
				missing.length > 0
					? `Fill in ${Arr.join(missing, " and ")} first.`
					: isReady
						? "Creates a copy you own. Edit or delete it freely."
						: "Creating it now is fine. The widgets stay empty until the data shows up, then fill in on their own.",
			),
		],
		actions: isReady
			? [
					GatedControl(h, { grants: panel.grants }, "dashboards:edit", (isLocked) =>
						Button(
							h,
							{
								size: "sm",
								isDisabled: missing.length > 0 || isLocked,
								isLoading: panel.isCreating,
							},
							[
								"Create dashboard",
								Icon(h, "ArrowRightIcon", {}).attr("data-icon", "inline-end"),
							],
						).on("click", create),
					),
				]
			: [
					GatedControl(h, { grants: panel.grants }, "dashboards:edit", (isLocked) =>
						Button(
							h,
							{
								size: "sm",
								variant: "outline",
								isDisabled: missing.length > 0 || isLocked,
								isLoading: panel.isCreating,
							},
							["Create it anyway"],
						).on("click", create),
					),
					LinkButton(h, { size: "sm", href: setupHref(template) }, [
						`Set up ${template.requirement?.setupLabel ?? "the collector"}`,
						Icon(h, "ExternalLinkIcon", {}).attr("data-icon", "inline-end"),
					]),
				],
	})
}

export const detailPanel = (
	h: H,
	panel: PanelInputs,
	template: V2DashboardTemplate,
	readiness: TemplateReadiness | undefined,
	timeZone: string,
) => {
	const isReady = readiness?.ready !== false
	const composition = compositionLabel(template.preview)
	return VStack(h, { gap: "6", className: "bg-inherit p-8" })
		.key(template.id)
		.children(
			VStack(h, { gap: "3" }).children(
				HStack(h, { gap: "3" }).children(
					HStack(h, {
						align: "center",
						justify: "center",
						as: "span",
						className: "border-border bg-card size-8.5 shrink-0 rounded-md border",
					}).children(Icon(h, templateIcon(template.id, template.category), { size: 16 })),
					VStack(h, { gap: "1", shrink: true }).children(
						Heading(h, { level: 2, variant: "title" }).children(template.name),
						HStack(h, {
							gap: "2",
							align: "center",
							className: typographyClass({ tone: "muted", size: "2xs" }),
						}).children(
							h.span(CATEGORY_LABELS.get(template.category) ?? template.category),
							h.span.class("text-border").children("/"),
							Typography(h, { numeric: true }).children(
								widgetCountLabel(template),
								composition === "" ? [] : [` · ${composition}`],
							),
						),
					),
				),
				h.p
					.class("text-muted-foreground max-w-140 text-sm leading-relaxed")
					.children(template.description),
			),
			VStack(h, { gap: "2" }).children(
				livePreview(h, panel, template, timeZone),
				Typography(h, { size: "2xs", tone: "subtle", as: "p" }).children(
					"That's the dashboard you'd get right now.",
				),
			),
			requirementBlock(h, template, readiness, panel.nowMs ?? 0, timeZone),
			parameterFields(h, panel, template),
			createRow(h, panel, template, isReady),
		)
}
