// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list's rows, section headers and loading skeleton. */
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { Html } from "effect/ui/html"
import { pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { ROW_FOCUSED_CLASS, rowFocusAttributes } from "@maple/views/kit/RowFocus"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { Skeleton, SkeletonSlowNote } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { RelativeTime } from "../../../kit/RelativeTime"
import { displayName, type ListDashboard } from "./data"
import { ListMessage } from "./messages"

type H = Html.H<ListMessage>

/** The keyboard-focused row, scrolled into view as J / K move. */
export const DashboardsFocusedRow = Html.ref("DashboardsFocusedRow", "div")

export const rowMenuIdOf = (id: string): string => `dashboard-row-menu-${id}`

export type RowContext = Readonly<{
	nowMs: number
	timeZone: string
	focusedId: string | null
	menuEntries: ReadonlyArray<MenuEntry<ListMessage>>
}>

const dashboardHref = (id: string) =>
	hrefOf(AppRoute.Dashboard({ dashboardId: AppRoute.Dashboard.fields.dashboardId.make(id), search: {} }))

const MAX_ROW_TAGS = 3

const RowTags = (h: H, tags: ReadonlyArray<string>) => {
	if (tags.length === 0) return null
	const shown = tags.slice(0, MAX_ROW_TAGS)
	const overflow = tags.length - shown.length
	return HStack(h, {
		gap: "1",
		align: "center",
		shrink: true,
		as: "span",
		className: "hidden max-w-[45%] overflow-hidden md:inline-flex",
	}).children(
		...Arr.map(shown, (tag) =>
			Badge(h, { variant: "muted", size: "xs", className: "max-w-24" }).children(
				TruncatedText(h, { text: tag }),
			),
		),
		overflow > 0 &&
			Badge(h, { variant: "muted", size: "xs", className: "shrink-0" })
				.attr("title", Arr.join(tags, ", "))
				.children(`+${overflow}`),
	)
}

/** The name, optional tags, the reads line on narrow screens and the description. */
const RowText = (h: H, dashboard: ListDashboard, widgets: string) => {
	const isEmpty = dashboard.widgetCount === 0
	const name = displayName(dashboard.name)
	return VStack(h, { gap: "0.5", shrink: true, as: "span", className: "grow" }).children(
		HStack(h, { gap: "2", align: "center", shrink: true, as: "span" }).children(
			h.span
				.attrs({
					class: cn(
						typographyClass({ size: "sm", weight: "medium", truncate: true }),
						Str.trim(dashboard.name) !== "" ? "text-foreground" : "text-muted-foreground",
					),
					title: name,
				})
				.children(name),
			RowTags(h, dashboard.tags),
		),
		h.span.class("text-muted-foreground truncate font-mono text-2xs sm:hidden").children(
			Arr.join(
				Arr.filter([isEmpty ? "no widgets" : widgets, dashboard.readsShort], (part) => part !== ""),
				" · ",
			),
		),
		dashboard.description !== null &&
			dashboard.description !== "" &&
			h.span
				.class("text-muted-foreground hidden truncate text-2xs sm:block")
				.children(dashboard.description),
	)
}

/** The widget count and what the widgets read, right-aligned from `sm`. */
const RowReads = (h: H, dashboard: ListDashboard, widgets: string) => {
	const isEmpty = dashboard.widgetCount === 0
	return h.span
		.attrs({ title: dashboard.readsFull, class: "hidden w-40 shrink-0 flex-col items-end sm:flex" })
		.children(
			h.span
				.class(
					cn(
						typographyClass({ size: "2xs", mono: true }),
						isEmpty ? "text-severity-warn" : "text-foreground",
					),
				)
				.children(isEmpty ? "no widgets" : widgets),
			Typography(h, { size: "3xs", tone: "muted", mono: true, truncate: true }).children(
				isEmpty ? [] : [dashboard.readsShort],
			),
		)
}

/** One link for the whole row, then the star and the kebab above it. */
export const DashboardRow = (h: H, context: RowContext, dashboard: ListDashboard, isFavorite: boolean) => {
	const isFocused = context.focusedId === dashboard.id
	const widgets = `${dashboard.widgetCount} ${pluralize(dashboard.widgetCount, "widget")}`
	const name = displayName(dashboard.name)
	const row = h.div.key(dashboard.id).attrs({
		class: cn(
			ROW_FOCUSED_CLASS,
			"group relative flex items-center border-b border-border last:border-b-0 hover:bg-surface-sunken active:bg-surface-sunken focus-within:bg-surface-sunken",
		),
		...rowFocusAttributes(isFocused),
	})
	return (isFocused ? row.ref(DashboardsFocusedRow) : row).children(
		h.span.attrs({
			"aria-hidden": "true",
			class: cn("h-13 w-0.5 shrink-0", isFavorite ? "bg-primary" : "bg-transparent"),
		}),
		h.a
			.attrs({
				class: "flex min-w-0 grow items-center gap-3 py-2.5 pr-2 pl-3 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset rounded-sm",
				href: dashboardHref(dashboard.id),
			})
			.children(
				HStack(h, {
					align: "center",
					justify: "center",
					as: "span",
					className: "size-5.5 shrink-0 rounded-sm border border-border bg-card",
				}).children(
					Icon(h, dashboard.glyph, {
						size: 12,
						className: dashboard.widgetCount === 0 ? "text-muted-foreground" : "text-foreground",
					}),
				),
				RowText(h, dashboard, widgets),
				RowReads(h, dashboard, widgets),
				RelativeTime(h, {
					variant: "orDate",
					mono: true,
					value: dashboard.updatedAt,
					nowMs: context.nowMs,
					timeZone: context.timeZone,
					className: "text-muted-foreground w-24 shrink-0 text-right text-2xs",
				}),
			),
		HStack(h, { gap: "0.5", align: "center", className: "shrink-0 pr-2 pl-1" }).children(
			IconButton(
				h,
				{
					size: "icon-xs",
					label: isFavorite ? `Unstar ${name}` : `Star ${name}`,
					tone: isFavorite ? "primary" : "faint",
				},
				[Icon(h, isFavorite ? "StarFilledIcon" : "StarIcon")],
			)
				.attrs({ "aria-pressed": isFavorite ? "true" : "false" })
				.on("click", ListMessage.ToggledFavorite({ id: dashboard.id })),
			RowActionsMenu(h, {
				key: `row-menu-${dashboard.id}`,
				id: rowMenuIdOf(dashboard.id),
				entries: context.menuEntries,
				label: `More actions for ${name}`,
				className: "text-muted-foreground",
				onEmit: (event) =>
					event._tag === "SelectedItem"
						? ListMessage.PickedRowAction({ rowId: dashboard.id, value: event.value })
						: undefined,
			}),
		),
	)
}

const GHOST_ROWS = [
	{ name: "w-44", description: "w-80", reads: "w-24" },
	{ name: "w-32", description: "w-64", reads: "w-16" },
	{ name: "w-52", description: "w-96", reads: "w-28" },
	{ name: "w-36", description: "w-72", reads: "w-20" },
	{ name: "w-40", description: "w-56", reads: "w-24" },
	{ name: "w-28", description: "w-88", reads: "w-16" },
] as const

const ghost = (h: H, className: string) => Skeleton(h, { className })

export const ListSkeleton = (h: H) =>
	h.div.attrs({ role: "status", "aria-label": "Loading dashboards" }).children(
		h.span.class("sr-only").children("Loading dashboards"),
		SkeletonSlowNote(h, "pb-3"),
		h.div.attrs({ "aria-hidden": "true" }).children(
			HStack(h, { gap: "2", align: "center", wrap: true, className: "pb-3" }).children(
				ghost(h, "h-8 grow sm:max-w-70"),
				ghost(h, "h-8 w-32 shrink-0"),
				ghost(h, "h-8 w-16 shrink-0"),
				ghost(h, "h-8 w-36 shrink-0"),
			),
			HStack(h, { gap: "2", align: "center", className: "pb-2" }).children(ghost(h, "h-2.5 w-24")),
			Arr.map(GHOST_ROWS, (row, index) =>
				HStack(h, {
					align: "center",
					className:
						"h-13 border-b border-border last:border-b-0 animate-tile-in motion-reduce:animate-none",
				})
					.attrs({ style: `animation-delay: ${index * 40}ms` })
					.children(
						h.span.class("w-0.5 shrink-0"),
						ghost(h, "ml-3 size-5.5 shrink-0 rounded-sm"),
						VStack(h, { gap: "1.5", shrink: true, className: "grow px-3" }).children(
							ghost(h, `h-3 ${row.name}`),
							ghost(h, `h-2.5 ${row.description} opacity-60`),
						),
						h.div
							.class("hidden w-40 shrink-0 flex-col items-end gap-1.5 sm:flex")
							.children(ghost(h, "h-2.5 w-16"), ghost(h, `h-2.5 ${row.reads} opacity-60`)),
						HStack(h, { align: "stretch", justify: "end", className: "w-24 shrink-0" }).children(
							ghost(h, "h-2.5 w-12 opacity-60"),
						),
						HStack(h, { gap: "1.5", align: "center", className: "shrink-0 pr-2 pl-3" }).children(
							ghost(h, "size-3.5 shrink-0 rounded-sm opacity-50"),
							ghost(h, "size-3.5 shrink-0 rounded-sm opacity-50"),
						),
					),
			),
		),
	)
