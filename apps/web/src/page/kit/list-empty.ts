import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { empty, emptyDescription, emptyHeader, emptyMedia, emptyTitle } from "@maple/views/ui/empty"
import { icon, type IconName } from "@maple/views/ui/icon"
import { emptyActions } from "@maple/views/ui/signal-empty-state"
import type { DocsPage } from "./docs"
import { docsLink } from "./signal-empty-state"

// A list's first-run empty: icon, title, what the thing is, the create action and its docs, one padding everywhere.

export type ListEmptyOptions = Readonly<{
	icon: IconName
	title: string
	description: ReadonlyArray<Html | string>
	/** Starting points between the description and the actions (templates to pick). */
	content?: ReadonlyArray<Html>
	/** The create button (or link), drawn before the docs link. */
	actions?: ReadonlyArray<Html>
	/** The guide for the thing the list holds; only pages in `DOCS`. */
	docs?: DocsPage
	/** `dashed`: a placeholder box inside a card or tab body. */
	frame?: "none" | "dashed"
	className?: string
}>

/** The first-run empty for a list page; `frame: "dashed"` boxes it inside a card or tab body. */
export const listEmpty = <M>(h: HtmlBuilder<M>, options: ListEmptyOptions): Html => {
	const links = [
		...(options.actions ?? []),
		...(options.docs === undefined ? [] : [docsLink(h, options.docs)]),
	]
	return empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, options.icon, { size: 18 })]),
				emptyTitle(h, [options.title]),
				emptyDescription(h, options.description),
			]),
			...(options.content ?? []),
			...(links.length === 0 ? [] : [emptyActions(h, links)]),
		],
		cn(
			"py-12 md:py-16",
			options.frame === "dashed" && "rounded-md border border-dashed",
			options.className,
		),
	)
}
