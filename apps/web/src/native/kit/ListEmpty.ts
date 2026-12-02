// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { type DocsPage, docsUrl } from "../../page/kit/docs"

// A list's first-run empty (Effect UI), as `page/kit/list-empty`: icon, title, what the thing is,
// the create action and its docs, one padding everywhere.

export type ListEmptyOptions<M> = Readonly<{
	icon: IconName
	title: string
	description: ReadonlyArray<View.Content<M> | string>
	/** Starting points between the description and the actions (templates to pick). */
	content?: ReadonlyArray<View.Content<M>> | undefined
	/** The create button (or link), drawn before the docs link. */
	actions?: ReadonlyArray<View.Content<M>> | undefined
	/** The guide for the thing the list holds; only pages in `DOCS`. */
	docs?: DocsPage | undefined
	/** `dashed`: a placeholder box inside a card or tab body. */
	frame?: "none" | "dashed" | undefined
	className?: string | undefined
}>

export const ListEmpty = <M>(h: Html.H<M>, options: ListEmptyOptions<M>) => {
	const links = [
		...(options.actions ?? []),
		...(options.docs === undefined ? [] : [DocsLink(h, docsUrl(options.docs))]),
	]
	return Empty(
		h,
		cn(
			"py-12 md:py-16",
			options.frame === "dashed" && "rounded-md border border-dashed",
			options.className,
		),
	).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, options.icon, { size: 18 })),
			EmptyTitle(h).children(options.title),
			EmptyDescription(h).children(options.description),
		),
		options.content ?? [],
		links.length > 0 && EmptyActions(h).children(links),
	)
}
