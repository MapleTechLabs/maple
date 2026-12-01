import { cn } from "@maple/ui/lib/utils"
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
} from "@maple/views/ui/page-layout.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import {
	pageDescription,
	pageHeaderActions,
	pageHeader as layoutHeader,
	pageTitle,
} from "@maple/views/ui/page-layout"

// The dashboard page below the shell's top bar: its filter rail, content column, sticky header and
// scroll area. Below `lg` the shell lifts both rails out of the body into sheets (`@maple/views/ui/page-rails`).

export type DashboardPageOptions = Readonly<{
	filters?: Html | undefined
	filtersWidth?: string | undefined
	/** What the filter rail holds when it is not filters (a settings nav): names its sheet below `lg`. */
	filtersLabel?: string | undefined
	titleContent?: Html | undefined
	/** A plain page title, drawn as the page `<h1>` when there is no `titleContent`. */
	title?: string | undefined
	/** One line under the `title`, in the header so it sits tight to the `<h1>`. */
	description?: Html | string | undefined
	/** The header's right side: `headerActions` and the time controls, already composed. */
	actions?: Html | undefined
	/** Page tabs pinned under the header. */
	tabs?: Html | undefined
	scrollClassName?: string | undefined
	/**
	 * The body's column (`page-column`). Defaults to `wide`, a 1536px cap; `full` is for a
	 * page whose content is the canvas (traces, the service map, a dashboard grid).
	 */
	width?: PageWidth | undefined
	/** The gap between the body's top-level blocks. */
	gap?: PageGap | undefined
	/** Replaces the composed header (a page with its own title block). */
	header?: Html | undefined
	/** Inline at `lg` and up, a sheet below it (the shell lifts it). */
	rightPanel?: Html | undefined
	rightPanelWidth?: string | undefined
	/** Pinned under the header and tabs (a chart, a toolbar, a banner). */
	sticky?: Html | undefined
	/** The body owns its scrolling, with no scroll area. */
	fill?: boolean | undefined
	/** A scroller below has left the top: the sticky area raises its shadow. */
	isScrolled?: boolean | undefined
	/** Below `md` the header and tabs scroll away with the body, for a header too tall to pin on a phone. */
	unpinHeaderOnMobile?: boolean | undefined
}>

export const pageBody = <M>(h: HtmlBuilder<M>, children: ReadonlyArray<Html>): Html =>
	h.div([h.Class(pageBodyStyles), h.DataAttribute("slot", "page-body")], children)

/**
 * The inline filter rail (lg and up). A rail with no facets to offer (`filterSidebarFrame`'s
 * `isIdle`) is hidden, so the content takes its width.
 */
export const filterRail = <M>(h: HtmlBuilder<M>, child: Html, width?: string, label?: string): Html =>
	h.aside(
		[
			h.DataAttribute("slot", "page-filter-sidebar"),
			...(label === undefined ? [] : [h.DataAttribute("rail-label", label)]),
			h.Class(
				cn(
					pageFilterSidebarStyles,
					width ?? pageFilterSidebarWidthStyles,
					"has-[[data-rail-idle]]:hidden",
				),
			),
		],
		[child],
	)

/** `attributes` adds state on the `<main>` (a loading placeholder's busy flag). */
export const pageContent = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html>,
	attributes: ReadonlyArray<Attribute<M>> = [],
	className?: string,
): Html =>
	h.main(
		[
			h.Id("main-content"),
			h.DataAttribute("slot", "page-content"),
			h.Class(cn(pageContentStyles, className)),
			...attributes,
		],
		children,
	)

export const pageHeader = <M>(
	h: HtmlBuilder<M>,
	titleContent: Html | undefined,
	actions: Html | undefined,
	className?: string,
): Html =>
	layoutHeader(
		h,
		// An empty text block still holds the actions to the right.
		{ titleContent: titleContent ?? h.div([], []), className },
		actions === undefined ? [] : [pageHeaderActions(h, [actions])],
	)

const stickyArea = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html>,
	isScrolled: boolean,
	width: PageWidth,
): Html =>
	h.div(
		[
			h.DataAttribute("slot", "page-sticky-area"),
			h.Class(cn(pageStickyAreaStyles, isScrolled && pageStickyAreaScrolledStyles)),
		],
		// The header caps at the body's width, so the title sits over the column it heads.
		PAGE_WIDTH[width] === null
			? children
			: [h.div([h.Class(cn("w-full space-y-4", PAGE_WIDTH[width]))], children)],
	)

export const UNPINNED_BODY = "max-md:flex-none max-md:overflow-visible"

const fillArea = <M>(h: HtmlBuilder<M>, children: ReadonlyArray<Html>, className?: string): Html =>
	h.div([h.DataAttribute("slot", "page-fill"), h.Class(cn(pageFillStyles, className))], children)

// Every capped width is left-aligned on the page gutter, so the header, body and top bar share one edge.
export const PAGE_WIDTH = {
	full: null,
	wide: "max-w-(--breakpoint-2xl)",
	narrow: "max-w-3xl",
	settings: "max-w-4xl",
} as const
export const PAGE_GAP = { none: null, sm: "gap-3", md: "gap-4", lg: "gap-6" } as const
export type PageWidth = keyof typeof PAGE_WIDTH
export type PageGap = keyof typeof PAGE_GAP

const scrollArea = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html>,
	className?: string,
	width: PageWidth = "wide",
	gap: PageGap = "none",
): Html =>
	width === "full"
		? h.div(
				[
					h.DataAttribute("slot", "page-scroll-area"),
					h.Class(cn(pageScrollAreaStyles, PAGE_GAP[gap], className)),
				],
				children,
			)
		: h.div(
				[h.DataAttribute("slot", "page-scroll-area"), h.Class(cn(pageScrollAreaStyles, className))],
				[
					h.div(
						[
							h.DataAttribute("slot", "page-column"),
							h.Class(cn("flex w-full flex-col", PAGE_WIDTH[width], PAGE_GAP[gap])),
						],
						children,
					),
				],
			)

/** The scroll area on its own, for a page that lays out its header and footer itself. */
export const pageScrollArea = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ className?: string; width?: PageWidth; gap?: PageGap }>,
	children: ReadonlyArray<Html>,
): Html => scrollArea(h, children, options.className, options.width, options.gap)

/** The common page: optional filter rail, then the content column with header and scroll area. */
export const dashboardPage = <M>(
	h: HtmlBuilder<M>,
	options: DashboardPageOptions,
	children: ReadonlyArray<Html>,
): Html => {
	const heading =
		options.title === undefined
			? undefined
			: pageTitle(h, { title: options.title, className: "leading-8" }, [options.title])
	const titleContent =
		options.titleContent ??
		(heading === undefined || options.description === undefined
			? heading
			: h.div(
					[h.Class("flex flex-col gap-1")],
					[heading, pageDescription(h, [options.description], "text-sm")],
				))
	const hasHeader = titleContent !== undefined || options.actions !== undefined
	// A page that owns its scrolling is a canvas: its header spans the full width with it.
	const width = options.width ?? (options.fill === true ? "full" : "wide")
	const header = options.header ?? (hasHeader ? pageHeader(h, titleContent, options.actions) : undefined)
	// The column scrolls as a whole below `md`; the body grows to its content inside it.
	const unpin = options.unpinHeaderOnMobile === true
	const sticky = [
		...(header === undefined ? [] : [header]),
		...(options.tabs === undefined
			? []
			: [h.div([h.DataAttribute("slot", "page-tabs"), h.Class("min-w-0")], [options.tabs])]),
		...(options.sticky === undefined || options.sticky === null ? [] : [options.sticky]),
	]
	return pageBody(h, [
		...(options.filters === undefined
			? []
			: [filterRail(h, options.filters, options.filtersWidth, options.filtersLabel)]),
		pageContent(
			h,
			[
				...(sticky.length > 0 ? [stickyArea(h, sticky, options.isScrolled ?? false, width)] : []),
				options.fill === true
					? fillArea(h, children, unpin ? UNPINNED_BODY : undefined)
					: scrollArea(
							h,
							children,
							cn(options.scrollClassName, unpin && UNPINNED_BODY),
							width,
							options.gap,
						),
			],
			[],
			unpin ? "max-md:overflow-y-auto" : undefined,
		),
		...(options.rightPanel === undefined
			? []
			: [
					h.aside(
						[
							h.DataAttribute("slot", "page-right-sidebar"),
							h.Class(
								cn(
									pageRightSidebarStyles,
									options.rightPanelWidth ?? pageRightSidebarWidthStyles,
								),
							),
						],
						[options.rightPanel],
					),
				]),
	])
}
