import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	pageDescriptionStyles,
	pageHeaderActionsStyles,
	pageHeaderDescriptionStyles,
	pageHeaderStyles,
	pageHeaderTextStyles,
	pageLayoutStyles,
	pageTitleStyles,
	pageTitleWrapStyles,
} from "./page-layout.styles"

// A page's header (Effect UI): title, description and header actions, as `../ui/page-layout`.

/** `PageLayout.Root`: the inset's column of top bar, banners and page body. */
export const PageLayoutRoot = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ "data-slot": "page-layout", class: cn(pageLayoutStyles, className) })

export type PageTitleOptions = Readonly<{
	/** The native tooltip when the title truncates. */
	title?: string | undefined
	className?: string | undefined
	/** `2` when the page title sits under another page's `h1` (a flow in a drawer). */
	level?: 1 | 2 | undefined
	/** A title that is a sentence (a status line): wraps onto a second line, never truncates. */
	wrap?: boolean | undefined
	/** `row` sets a 32px line, so the title centres on a row of header actions. */
	leading?: "default" | "row" | undefined
	/** A title that is machine text: a tool name, an id. */
	mono?: boolean | undefined
	/** An unnamed item's stand-in name ("Untitled dashboard"), in muted ink. */
	placeholder?: boolean | undefined
	/** A title that renames on click: it lightens on hover and press. */
	renamable?: boolean | undefined
}>

/** `PageLayout.Title`: the one canonical page `<h1>`. The builder comes back for handlers and children. */
export const PageTitle = <M>(h: Html.H<M>, options: PageTitleOptions = {}) =>
	(options.level === 2 ? h.h2 : h.h1).attrs({
		"data-slot": "page-title",
		class: cn(
			options.wrap === true ? pageTitleWrapStyles : pageTitleStyles,
			options.leading === "row" && "leading-8",
			options.mono === true && "font-mono",
			options.renamable === true &&
				"cursor-pointer hover:text-foreground-soft active:text-foreground-soft",
			options.placeholder === true && "text-muted-foreground",
			options.className,
		),
		title: options.title,
	})

export const PageDescription = <M>(h: Html.H<M>, className?: string) =>
	h.p.attrs({ "data-slot": "page-description", class: cn(pageDescriptionStyles, className) })

/** `R`: what the title content and the actions need provided. */
export type PageHeaderOptions<M, R = never> = Readonly<{
	title?: string | undefined
	titleContent?: View.Content<M, R> | undefined
	/** One line under the title and actions row, as wide as the header. */
	description?: View.Content<M, R> | string | undefined
	className?: string | undefined
}>

/** `PageLayout.Header`; `null` when it has no content. `children` follow the text block (the actions). */
export const PageHeader = <M, R = never>(
	h: Html.H<M>,
	options: PageHeaderOptions<M, R>,
	children: ReadonlyArray<View.Content<M, R>> = [],
) => {
	const title = options.title ?? ""
	const { description } = options
	const hasDescription = description !== undefined && description !== null && description !== ""
	if (title === "" && options.titleContent === undefined && !hasDescription && children.length === 0)
		return null
	return h.div
		.attrs({ "data-slot": "page-header", class: cn(pageHeaderStyles, options.className) })
		.children(
			h.div
				.class(pageHeaderTextStyles)
				.children(
					options.titleContent !== undefined
						? options.titleContent
						: title !== "" && PageTitle(h, { title }).children(title),
				),
			hasDescription && PageDescription(h, pageHeaderDescriptionStyles).children(description),
			children,
		)
}

export const PageHeaderActions = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ "data-slot": "page-header-actions", class: cn(pageHeaderActionsStyles, className) })
