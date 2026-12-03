// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"

// A panel's last band that opens on a long block of monospace text (Effect UI), as
// `page/kit/disclosure-strip`. The browser keeps the open state, so the page's Model holds none.

/** The strip's open block on its own: a capped, scrolling run of monospace text on the sunken wash. */
export const MonospaceBlock = <M>(h: Html.H<M>, text: string) =>
	h.pre
		.class(
			"max-h-72 overflow-auto border-t bg-surface-sunken px-4 pt-3 pb-8 [mask-image:linear-gradient(to_bottom,black_80%,transparent)] font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground-soft",
		)
		.children(text)

/** A ruled band at a panel's foot, closed by default, that opens on a long monospace block. */
export const DisclosureStrip = <M>(
	h: Html.H<M>,
	options: Readonly<{ label: View.Content<M> | string; text: string }>,
) =>
	h.details.class("group/disclosure border-t").children(
		h.summary
			.class(
				"flex cursor-pointer list-none items-center gap-1.5 px-4 py-2.5 text-xs text-muted-foreground select-none hover:text-foreground active:text-foreground [&::-webkit-details-marker]:hidden",
			)
			.children(
				Icon(h, "ChevronRightIcon", {
					size: 12,
					className: "transition-transform group-open/disclosure:rotate-90",
				}),
				options.label,
			),
		MonospaceBlock(h, options.text),
	)
