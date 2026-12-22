import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { PageHeader, PageHeaderActions, PageTitle } from "@maple/views/kit/PageLayout"
import {
	pageBodyStyles,
	pageContentStyles,
	pageFillStyles,
	pageFilterSidebarStyles,
	pageFilterSidebarWidthStyles,
	pageRightSidebarStyles,
	pageRightSidebarWidthStyles,
	pageScrollAreaStyles,
	pageStickyAreaScrolledStyles,
	pageStickyAreaStyles,
} from "@maple/views/kit/page-layout.styles"
import { Option } from "effect"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogDescription, DialogHeader, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import {
	pageFilterSheetHeaderStyles,
	pageFilterSheetStyles,
	pageRightSheetHeaderStyles,
	pageRightSheetStyles,
} from "@maple/views/kit/page-layout.styles"
import {
	filterRailDescription,
	filterRailTitle,
	RIGHT_RAIL_DESCRIPTION,
	RIGHT_RAIL_TITLE,
} from "@maple/views/kit/page-rails.helpers"
import { TitleRow } from "./DetailHeader"
import { PAGE_GAP, PAGE_WIDTH, type PageGap, type PageWidth, UNPINNED_BODY } from "./dashboard-page"
import { FILTER_SHEET_ID, RIGHT_SHEET_ID } from "../root/shell/state"
import type { NativePageEnvelope } from "../context"

// The dashboard page below the shell's top bar (Effect UI), as `page/kit/dashboard-page` draws it:
// its filter rail, content column, sticky header and scroll area. Below `xl` the rails are sheets the
// page draws itself (`rails`), where the shell lifts a Foldkit page's rails into its own.

export type { PageGap, PageWidth } from "./dashboard-page"

/**
 * The page's rails below `xl`: each draws as a sheet instead of inline, open while the shell holds
 * it open (`openRail`, from the trigger in its top bar). `onClose` must run `CloseRailSheet`.
 */
export type RailSheets<M> = Readonly<{
	isSheet: boolean
	open: NativePageEnvelope["openRail"]
	onClose: M
}>

/** The rails' sheet state from the page's props; `onClose` is the page's message that runs `CloseRailSheet`. */
export const railSheetsOf = <M>(props: NativePageEnvelope, onClose: M): RailSheets<M> => ({
	isSheet: props.media.isBelowLg,
	open: props.openRail,
	onClose,
})

/**
 * A rail below `xl`, as the shell's `pageRailSheet` draws a Foldkit page's: a side sheet with an
 * sr-only header. Its id is the shell's sheet id, so closing hands focus back to the top bar trigger.
 */
export const RailSheet = <M, R>(
	h: Html.H<M>,
	options: Readonly<{
		side: "left" | "right"
		label: Option.Option<string>
		open: boolean
		onClose: M
	}>,
	children: View.Content<M, R>,
) => {
	const isLeft = options.side === "left"
	const id = isLeft ? FILTER_SHEET_ID : RIGHT_SHEET_ID
	return Dialog(h, {
		key: id,
		props: { id, kind: "sheet", open: options.open },
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				side: options.side,
				className: isLeft ? pageFilterSheetStyles : pageRightSheetStyles,
			})?.children(
				DialogHeader(
					h,
					"sheet",
					isLeft ? pageFilterSheetHeaderStyles : pageRightSheetHeaderStyles,
				).children(
					DialogTitle(h, "sheet", id).children(
						isLeft ? filterRailTitle(options.label) : RIGHT_RAIL_TITLE,
					),
					DialogDescription(h, "sheet", id).children(
						isLeft ? filterRailDescription(options.label) : RIGHT_RAIL_DESCRIPTION,
					),
				),
				children,
			) ?? h.text(""),
	})
}

/** `RF`, `RA`, `RS`, `RT`: what the rail, the actions, the sticky area and the title need (their queries). */
export type DashboardPageOptions<M, RF = never, RA = never, RS = never, RT = never> = Readonly<{
	filters?: View.Content<M, RF> | undefined
	filtersWidth?: string | undefined
	/** What the filter rail holds when it is not filters (a settings nav): names its landmark, and its sheet below `xl`. */
	filtersLabel?: string | undefined
	titleContent?: View.Content<M, RT> | undefined
	/** A plain page title, drawn as the page `<h1>` when there is no `titleContent`. */
	title?: string | undefined
	/** Beside the `title`, outside the `<h1>`: a connection chip or two, which drop below it when narrow. */
	titleAdornment?: View.Content<M> | ReadonlyArray<View.Content<M>> | undefined
	/** One line under the `title`, the full width of the header. */
	description?: View.Content<M> | string | undefined
	/** The header's right side: `headerActions` and the time controls, already composed; `null` keeps an empty slot. */
	actions?: View.Content<M, RA> | null | undefined
	/** Page tabs pinned under the header. */
	tabs?: View.Content<M> | undefined
	scrollClassName?: string | undefined
	/** The body's column. Defaults to `wide`; `full` is for a page whose content is the canvas. */
	width?: PageWidth | undefined
	/** The gap between the body's top-level blocks. */
	gap?: PageGap | undefined
	/** Replaces the composed header (a page with its own title block). */
	header?: View.Content<M> | undefined
	/** Inline at `xl` and up, a sheet below it. Without `rails` there is no sheet, and it hides below `lg`. */
	rightPanel?: View.Content<M> | undefined
	rightPanelWidth?: string | undefined
	/** Pinned under the header and tabs (a chart, a toolbar, a banner). */
	sticky?: View.Content<M, RS> | null | undefined
	/** The body owns its scrolling, with no scroll area. */
	fill?: boolean | undefined
	/** A scroller below has left the top: the sticky area raises its shadow. */
	isScrolled?: boolean | undefined
	/** Below `md` the header and tabs scroll away with the body, for a header too tall to pin on a phone. */
	unpinHeaderOnMobile?: boolean | undefined
	/** Below `xl` (`isSheet`) the filter rail and right panel draw as sheets (`railSheetsOf`). */
	rails?: RailSheets<M> | undefined
}>

/** The header: the title block (an empty one still holds the actions to the right), then the actions. */
const Header = <M, R, RT = never>(
	h: Html.H<M>,
	titleContent: View.Content<M, RT> | undefined,
	description: View.Content<M> | string | undefined,
	actions: View.Content<M, R> | null | undefined,
) =>
	PageHeader<M, R | RT>(
		h,
		{ titleContent: titleContent ?? h.div, description },
		actions === undefined ? [] : [PageHeaderActions(h).children(actions)],
	)

const StickyArea = <M, R>(
	h: Html.H<M>,
	children: ReadonlyArray<View.Content<M, R>>,
	isScrolled: boolean,
	width: PageWidth,
) => {
	const cap = PAGE_WIDTH[width]
	return h.div
		.attrs({
			"data-slot": "page-sticky-area",
			class: cn(pageStickyAreaStyles, isScrolled && pageStickyAreaScrolledStyles),
		})
		.children(
			// The header caps at the body's width, so the title sits over the column it heads.
			cap === null ? children : h.div.class(cn("w-full space-y-4", cap)).children(children),
		)
}

/** The scroll area; a capped width wraps the children in the `page-column`, the hole either way. */
const ScrollArea = <M>(h: Html.H<M>, className: string | undefined, width: PageWidth, gap: PageGap) => {
	const cap = PAGE_WIDTH[width]
	return cap === null
		? h.div.attrs({
				"data-slot": "page-scroll-area",
				class: cn(pageScrollAreaStyles, PAGE_GAP[gap], className),
			})
		: h.div
				.attrs({ "data-slot": "page-column", class: cn("flex w-full flex-col", cap, PAGE_GAP[gap]) })
				.forward((column) =>
					h.div
						.attrs({
							"data-slot": "page-scroll-area",
							class: cn(pageScrollAreaStyles, className),
						})
						.children(column),
				)
}

/**
 * A scroll area of its own, for a `fill` page that pins something under it (a composer): as
 * `page/kit/dashboard-page`'s `pageScrollArea`, the hole its children go in.
 */
export const PageScrollArea = <M>(
	h: Html.H<M>,
	options: Readonly<{
		className?: string | undefined
		width?: PageWidth | undefined
		gap?: PageGap | undefined
	}> = {},
) => ScrollArea(h, options.className, options.width ?? "wide", options.gap ?? "none")

/** The common page: optional filter rail, then the content column with header and scroll area. */
export const DashboardPage = <
	M,
	const C extends View.Children<M>,
	RF = never,
	RA = never,
	RS = never,
	RT = never,
>(
	h: Html.H<M>,
	options: DashboardPageOptions<M, RF, RA, RS, RT>,
	children: C,
) => {
	const heading = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(options.title), (title) =>
			PageTitle(h, { title, className: "leading-8" }).children(title),
		),
	)
	const titleContent =
		options.titleContent ??
		(heading === undefined || options.titleAdornment === undefined
			? heading
			: TitleRow(h, heading, options.titleAdornment))
	// A `titleContent` holds its own description.
	const description =
		options.titleContent === undefined && heading !== undefined ? options.description : undefined
	const hasHeader = titleContent !== undefined || options.actions !== undefined
	// A page that owns its scrolling is a canvas: its header spans the full width with it.
	const width = options.width ?? (options.fill === true ? "full" : "wide")
	const header =
		options.header ?? (hasHeader ? Header(h, titleContent, description, options.actions) : undefined)
	// The column scrolls as a whole below `md`; the body grows to its content inside it.
	const unpin = options.unpinHeaderOnMobile === true
	const pinned = options.sticky === null ? undefined : options.sticky
	const sticky: ReadonlyArray<View.Content<M, RA | RS | RT>> = [
		...(header === undefined || header === null ? [] : [header]),
		...(options.tabs === undefined
			? []
			: [h.div.attrs({ "data-slot": "page-tabs", class: "min-w-0" }).children(options.tabs)]),
		// Twice as far from the header as from the rows it controls.
		...(pinned === undefined
			? []
			: options.fill === true || options.tabs !== undefined
				? [pinned]
				: [h.div.class("pt-4").children(pinned)]),
	]
	const sheets = options.rails?.isSheet === true ? options.rails : undefined
	return h.div.attrs({ class: pageBodyStyles, "data-slot": "page-body" }).children(
		options.filters !== undefined &&
			sheets !== undefined &&
			RailSheet(
				h,
				{
					side: "left",
					label: Option.fromNullishOr(options.filtersLabel),
					open: sheets.open === "filters",
					onClose: sheets.onClose,
				},
				options.filters,
			),
		options.filters !== undefined &&
			sheets === undefined &&
			h.aside
				.attrs({
					"data-slot": "page-filter-sidebar",
					"data-rail-label": options.filtersLabel,
					"aria-label": filterRailTitle(Option.fromNullishOr(options.filtersLabel)),
					class: cn(
						pageFilterSidebarStyles,
						options.filtersWidth ?? pageFilterSidebarWidthStyles,
						"has-[[data-rail-idle]]:hidden",
					),
				})
				.children(options.filters),
		h.main
			.attrs({
				id: "main-content",
				"data-slot": "page-content",
				class: cn(pageContentStyles, unpin ? "max-md:overflow-y-auto" : undefined),
			})
			.children(
				sticky.length > 0 && StickyArea(h, sticky, options.isScrolled ?? false, width),
				options.fill === true
					? h.div
							.attrs({
								"data-slot": "page-fill",
								class: cn(pageFillStyles, unpin ? UNPINNED_BODY : undefined),
							})
							.children(children)
					: ScrollArea(
							h,
							// The sticky area's own bottom padding is the gap under what it pins.
							cn(
								pinned !== undefined && "pt-0",
								options.scrollClassName,
								unpin && UNPINNED_BODY,
							),
							width,
							options.gap ?? "none",
						).children(children),
			),
		options.rightPanel !== undefined &&
			sheets !== undefined &&
			RailSheet(
				h,
				{
					side: "right",
					label: Option.none(),
					open: sheets.open === "right",
					onClose: sheets.onClose,
				},
				options.rightPanel,
			),
		options.rightPanel !== undefined &&
			sheets === undefined &&
			h.aside
				.attrs({
					"data-slot": "page-right-sidebar",
					class: cn(
						pageRightSidebarStyles,
						options.rails === undefined && "max-lg:hidden",
						options.rightPanelWidth ?? pageRightSidebarWidthStyles,
					),
				})
				.children(options.rightPanel),
	)
}
