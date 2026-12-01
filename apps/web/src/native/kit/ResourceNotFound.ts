// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"

// A detail page's not-found state (Effect UI): a warning tile, title, description and a way back,
// as `page/kit/resource-not-found`.

export type ResourceNotFoundOptions<M> = Readonly<{
	title: string
	/** Text, or text with inline markup (a mono id). */
	description?: string | ReadonlyArray<View.Content<M> | string> | undefined
	/** The media tile's glyph, at the icon's own size (default: the warning at 18). */
	icon?: View.Content<M> | undefined
	back?: Readonly<{ href: string; label: string }> | undefined
	className?: string | undefined
}>

export const ResourceNotFound = <M>(h: Html.H<M>, options: ResourceNotFoundOptions<M>) =>
	Empty(h, cn("md:py-12", options.className)).children(
		EmptyHeader(h).children(
			// One plain tile; a page-level title, between the error card's and the page H1.
			h.div
				.attrs({
					"aria-hidden": "true",
					class: "mb-4 flex size-9 items-center justify-center rounded-md border bg-surface-faint text-muted-foreground",
				})
				.children(options.icon ?? Icon(h, "CircleWarningIcon", { size: 18 })),
			EmptyTitle(h, "font-display text-lg font-semibold tracking-tight").children(options.title),
			options.description !== undefined && EmptyDescription(h, "text-ui").children(options.description),
		),
		options.back !== undefined &&
			LinkButton(h, { variant: "outline", size: "sm", href: options.back.href }, [options.back.label]),
	)
