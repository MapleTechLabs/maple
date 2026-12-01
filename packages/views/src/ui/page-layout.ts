import { cn } from "@maple/ui/lib/utils"
import {
	pageDescriptionStyles,
	pageHeaderActionsStyles,
	pageHeaderStyles,
	pageHeaderTextStyles,
	pageLayoutStyles,
	pageTitleStyles,
	pageTitleWrapStyles,
} from "./page-layout.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"

// A page's root and header: title, description and header actions.

type Children = ReadonlyArray<Html | string>

export const pageLayoutRoot = <M>(h: HtmlBuilder<M>, children: Children, className?: string): Html =>
	h.div([h.DataAttribute("slot", "page-layout"), h.Class(cn(pageLayoutStyles, className))], children)

/** `PageLayout.Title`: the one canonical page `<h1>`; `title` is the native tooltip when it truncates. */
export const pageTitle = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly title?: string | undefined
		readonly className?: string | undefined
		/** Behaviour on the heading itself (an inline-editable title's click to rename). */
		readonly attributes?: ReadonlyArray<Attribute<M>> | undefined
		/** `2` when the page title sits under another page's `h1` (a flow in a drawer). */
		readonly level?: 1 | 2 | undefined
		/** A title that is a sentence (a status line): wraps onto a second line, never truncates. */
		readonly wrap?: boolean | undefined
		/** `row` sets a 32px line, so the title centres on a row of header actions. */
		readonly leading?: "default" | "row" | undefined
		/** A title that is machine text: a tool name, an id. */
		readonly mono?: boolean | undefined
		/** An unnamed item's stand-in name ("Untitled dashboard"), in muted ink. */
		readonly placeholder?: boolean | undefined
		/** A title that renames on click: it lightens on hover and press. */
		readonly renamable?: boolean | undefined
	},
	children: Children,
): Html => {
	const attributes = [
		h.DataAttribute("slot", "page-title"),
		h.Class(
			cn(
				options.wrap === true ? pageTitleWrapStyles : pageTitleStyles,
				options.leading === "row" && "leading-8",
				options.mono === true && "font-mono",
				options.renamable === true &&
					"cursor-pointer hover:text-foreground-soft active:text-foreground-soft",
				options.placeholder === true && "text-muted-foreground",
				options.className,
			),
		),
		...(options.title === undefined ? [] : [h.Title(options.title)]),
		...(options.attributes ?? []),
	]
	return options.level === 2 ? h.h2(attributes, children) : h.h1(attributes, children)
}

export const pageDescription = <M>(h: HtmlBuilder<M>, children: Children, className?: string): Html =>
	h.p(
		[h.DataAttribute("slot", "page-description"), h.Class(cn(pageDescriptionStyles, className))],
		children,
	)

export interface PageHeaderOptions {
	readonly title?: string | undefined
	readonly titleContent?: Html | undefined
	readonly description?: string | undefined
	readonly className?: string | undefined
}

/** `PageLayout.Header`; renders nothing (`null`) when it has no content. */
export const pageHeader = <M>(
	h: HtmlBuilder<M>,
	options: PageHeaderOptions,
	children: Children = [],
): Html => {
	const title = options.title ?? ""
	const description = options.description ?? ""
	if (title === "" && options.titleContent === undefined && description === "" && children.length === 0) {
		return null
	}
	return h.div(
		[h.DataAttribute("slot", "page-header"), h.Class(cn(pageHeaderStyles, options.className))],
		[
			h.div(
				[h.Class(pageHeaderTextStyles)],
				[
					...(options.titleContent !== undefined
						? [options.titleContent]
						: title !== ""
							? [pageTitle(h, { title }, [title])]
							: []),
					...(description !== "" ? [pageDescription(h, [description])] : []),
				],
			),
			...children,
		],
	)
}

export const pageHeaderActions = <M>(h: HtmlBuilder<M>, children: Children, className?: string): Html =>
	h.div(
		[h.DataAttribute("slot", "page-header-actions"), h.Class(cn(pageHeaderActionsStyles, className))],
		children,
	)
