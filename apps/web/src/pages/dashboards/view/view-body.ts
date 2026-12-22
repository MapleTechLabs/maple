/** The dashboard view's states around the canvas: loading, not found, blank, banners and the title. */
import type { DashboardDocument } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { countLabel } from "@maple/ui/lib/format"
import { DividedList } from "@maple/views/kit/Rule"
import type { Html } from "effect/ui/html"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Card } from "@maple/views/kit/Card"
import { ChartSkeleton, type ChartSkeletonVariant } from "@maple/views/kit/ChartSkeleton"
import { Badge } from "@maple/views/kit/Display"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { InlineRenameInput } from "@maple/views/kit/InlineRenameInput"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { DetailEyebrow, DetailTitle } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { PageDocsLink } from "../../../kit/SignalEmptyState"

/** The ghost tiles: four stats, two charts, one wide chart. */
export const ViewSkeleton = <M>(h: Html.H<M>) => {
	const ghost = (index: number, className: string, variant: ChartSkeletonVariant) =>
		Card(h, `overflow-hidden animate-tile-in motion-reduce:animate-none ${className}`)
			.attr("style", `animation-delay: ${Num.multiply(index, 40)}ms`)
			.children(
				HStack(h, { align: "center", className: "px-3 pt-2.5 pb-1.5" }).children(
					Skeleton(h, { className: "h-3 w-24" }),
				),
				h.div.class("min-h-0 flex-1 px-3 pb-2.5").children(ChartSkeleton(h, variant)),
			)
	return h.div.attrs({ role: "status", "aria-label": "Loading dashboard" }).children(
		h.span.class("sr-only").children("Loading dashboard"),
		VStack(h, { gap: "3" })
			.attr("aria-hidden", "true")
			.children(
				h.div
					.class("grid grid-cols-2 gap-3 lg:grid-cols-4")
					.children(...Arr.map([0, 1, 2, 3], (index) => ghost(index, "h-28", "stat"))),
				Grid(h, { cols: 1, lg: 2, gap: "3" }).children(
					ghost(4, "h-64", "area"),
					ghost(5, "h-64", "bar"),
				),
				ghost(6, "h-64", "line"),
			),
	)
}

export const NotFound = <M>(h: Html.H<M>, dashboardId: string) =>
	ResourceNotFound(h, {
		title: "Dashboard not found",
		description: [
			"No dashboard with id ",
			InlineCode(h, { className: "break-all px-1.5 py-0.5" }).children(dashboardId),
		],
		back: { href: hrefOf(AppRoute.Dashboards({ search: {} })), label: "Back to all dashboards" },
		className: "py-24",
	})

const GRID_PREVIEW = [
	{ glyph: "ChartBarTrendUpIcon", className: "h-16 grow" },
	{ glyph: "ChartBarIcon", className: "h-16 w-16" },
	{ glyph: "TextWrapIcon", className: "h-16 w-10" },
] as const

/** An empty board: what widgets read, the first widget, or a template. */
export const BlankDashboard = <M>(
	h: Html.H<M>,
	options: Readonly<{
		grants: ReadonlyArray<Policy.Permission>
		canEdit: boolean
		isReadOnly: boolean
		onAddWidget: M
	}>,
) =>
	Empty(h, "py-16").children(
		EmptyMedia(h).children(
			HStack(h, { gap: "2", align: "stretch", className: "w-64" })
				.attr("aria-hidden", "true")
				.children(
					...Arr.map(GRID_PREVIEW, ({ glyph, className }) =>
						HStack(h, {
							justify: "center",
							className: `${className} rounded-md border border-dashed border-border bg-surface-well`,
						}).children(Icon(h, glyph, { size: 16, className: "text-foreground-faint" })),
					),
				),
		),
		EmptyHeader(h).children(
			EmptyTitle(h).children("Nothing on this board yet"),
			EmptyDescription(h).children(
				"Widgets read from the traces, logs, metrics and errors you already send: charts, single stats, tables and markdown notes.",
			),
		),
		EmptyContent(h, "max-w-none").children(
			HStack(h, { gap: "2", justify: "center", wrap: true }).children(
				GatedControl(h, { grants: options.grants }, "dashboards:edit", (isLocked) => {
					const button = Button(h, { size: "sm", isDisabled: options.isReadOnly || isLocked }, [
						Icon(h, "PlusIcon"),
						"Add your first widget",
					])
					return button.on("click", options.onAddWidget)
				}),
				LinkButton(
					h,
					{
						size: "sm",
						variant: "outline",
						href: hrefOf(AppRoute.DashboardsTemplates({ search: {} })),
					},
					["Start from a template"],
				),
				PageDocsLink(h, "dashboards"),
			),
			Typography(h, { size: "2xs", tone: "muted", mono: true, as: "p" }).children(
				options.isReadOnly || !options.canEdit
					? "Read-only. You can't add widgets to this dashboard."
					: "Templates create a new dashboard from this org's data.",
			),
		),
	)

/** A write failed: editing is off until the button, which sends the edit again when it was kept. */
export const PersistenceBanner = <M>(h: Html.H<M>, error: string, isEditKept: boolean, onRetry: M) =>
	Alert(h, { variant: "crit", size: "sm", className: "mb-4" }).children(
		AlertDescription(h, TONE_TEXT.crit).children(error, ". Dashboard editing is temporarily disabled."),
		AlertAction(h).children(
			Button(h, { size: "sm", variant: "outline" }, [isEditKept ? "Try again" : "Resume editing"]).on(
				"click",
				onRetry,
			),
		),
	)

export type TitleMessages<M> = Readonly<{
	onClick: M
	onDraft: (value: string) => M
	onSubmit: M
	onCancel: M
}>

const MAX_VISIBLE_TAGS = 5

/** The heading, or its input while renaming, with optional description and tags. */
export const BoardTitle = <M>(
	h: Html.H<M>,
	options: Readonly<{
		name: string
		description?: string | undefined
		tags?: ReadonlyArray<string> | undefined
		draft: string | null
		isReadOnly: boolean
		messages: TitleMessages<M>
	}>,
) => {
	const { messages } = options
	if (options.draft !== null && !options.isReadOnly)
		return VStack(h, { gap: "2.5", shrink: true }).children(
			DetailEyebrow(h, ["Dashboard"]),
			h.form.on("submit", messages.onSubmit, { preventDefault: true }).children(
				InlineRenameInput(h, { isPageTitle: true, className: "w-full" })
					.attrs({ value: options.draft, autofocus: "", "aria-label": "Dashboard name" })
					.on("input", ({ value }) => messages.onDraft(value))
					.on("blur", messages.onSubmit)
					.on("keydown", ({ key }) => (key === "Escape" ? messages.onCancel : undefined), {
						preventDefault: true,
					}),
			),
		)
	const isBlank = Str.trim(options.name) === ""
	const description = Str.trim(options.description ?? "")
	const tags = options.tags ?? []
	const shownTags = tags.slice(0, MAX_VISIBLE_TAGS)
	const overflowTags = Num.subtract(tags.length, shownTags.length)
	const meta =
		tags.length === 0
			? undefined
			: [
					...Arr.map(shownTags, (tag) => Badge(h, { variant: "muted", size: "xs" }).children(tag)),
					...(overflowTags > 0
						? [
								Badge(h, { variant: "muted", size: "xs" })
									.attr("title", Arr.join(tags, ", "))
									.children(`+${overflowTags}`),
							]
						: []),
				]
	return DetailTitle(h, {
		kind: ["Dashboard"],
		title: [isBlank ? "Untitled dashboard" : options.name],
		description: description === "" ? undefined : [description],
		meta,
		renamable: !options.isReadOnly,
		placeholder: isBlank,
		titleAttributes: {
			role: "button",
			tabindex: "0",
			"aria-disabled": options.isReadOnly ? "true" : "false",
		},
		onTitleClick: messages.onClick,
		onTitleKey: (key) => (key === "Enter" || key === " " ? messages.onClick : undefined),
	})
}

const SOURCE_LABEL = { grafana: "Grafana" } as const
const IMPORT_LIST_ID = "dashboard-import-report-items"

/** "Imported from Grafana: N items need attention", expanding to the list, until dismissed. */
export const ImportReportNotice = <M>(
	h: Html.H<M>,
	document: DashboardDocument,
	options: Readonly<{ isOpen: boolean; canDismiss: boolean; onToggle: M; onDismiss: M }>,
) => {
	const report = document.importReport
	if (report === undefined || report.items.length === 0) return null
	const count = report.items.length
	return Alert(h, { variant: "warn", size: "sm", role: "status", className: "mb-4" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children(
			`Imported from ${SOURCE_LABEL[report.source]}: ${countLabel(count, "item")} ${count === 1 ? "needs" : "need"} attention`,
		),
		options.isOpen &&
			AlertDescription(h).children(
				DividedList(h, { as: "ul", bordered: false, className: "mt-1 max-h-72 overflow-y-auto" })
					.attr("id", IMPORT_LIST_ID)
					.children(
						...Arr.map(report.items, (entry) =>
							h.li
								.class("py-2 last:pb-0")
								.children(Typography(h, { size: "sm", tone: "muted" }).children(entry)),
						),
					),
			),
		// Stays by the title when the list opens below it.
		AlertAction(h, "sm:self-start").children(
			Button(h, { size: "sm", variant: "ghost" }, [options.isOpen ? "Hide" : "Show"])
				.attrs({
					"aria-expanded": options.isOpen ? "true" : "false",
					"aria-controls": IMPORT_LIST_ID,
				})
				.on("click", options.onToggle),
			options.canDismiss &&
				Button(h, { size: "sm", variant: "outline" }, ["Dismiss"]).on("click", options.onDismiss),
		),
	)
}
